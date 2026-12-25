package livewire

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"sync"

	"github.com/coder/websocket"
)

// Options is how a server is configured.
type Options struct {
	// Authorize answers whether this caller may use the socket at all.
	//
	// The only place the library touches your application's idea of identity.
	// Nil accepts every upgrade, which is right behind a gateway that has
	// already authenticated and wrong on the open internet.
	Authorize func(request *http.Request) bool

	// Refusal is what to say before closing a socket that was refused. Said on
	// the socket and not only in a close code: a refusal arriving as a bare
	// disconnection is indistinguishable from a network fault.
	Refusal func(request *http.Request) string

	// Origins allowed to open a socket. Empty means same-origin only.
	Origins []string

	// MaxSubscriptionsPerConnection is how many subscriptions one connection
	// may hold open - SPEC §3.4. Zero sets no limit.
	//
	// One too many is answered by an error under its id; the socket and its
	// other subscriptions are left alone. Per connection: a user has one per
	// tab, so count what one tab of yours opens.
	MaxSubscriptionsPerConnection int

	// Logger. Nil uses the default.
	Logger *slog.Logger
}

// Server is one endpoint: every subscription of every client passes through it.
//
// It implements http.Handler, so it is mounted wherever the application wants:
//
//	mux.Handle("/my-service/ws", livewire.NewServer(registry, livewire.Options{...}))
type Server struct {
	registry *Registry
	options  Options
	logger   *slog.Logger

	// Every open connection, so a notification reaches all of them — SPEC §6.2.
	listeners sync.Map
}

func NewServer(registry *Registry, options Options) *Server {
	logger := options.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Server{registry: registry, options: options, logger: logger}
}

func (s *Server) ServeHTTP(writer http.ResponseWriter, request *http.Request) {
	socket, err := websocket.Accept(writer, request, &websocket.AcceptOptions{OriginPatterns: s.options.Origins})
	if err != nil {
		return
	}

	ctx := request.Context()
	if s.options.Authorize != nil && !s.options.Authorize(request) {
		reason := "Not authorised"
		if s.options.Refusal != nil {
			reason = s.options.Refusal(request)
		}
		s.logger.Warn("socket refused", "reason", reason)
		// The frame first, then the close - see SPEC §1. A proxy that drops
		// the close code would otherwise leave the client with nothing to
		// explain itself.
		// The frame first, then the close - SPEC §1.
		_ = writeFrame(ctx, socket, Envelope{
			Event: UpdateEvent,
			Data:  mustMarshal(errorFrame{ID: "connection", Type: "error", Reason: reason}),
		})
		_ = socket.Close(websocket.StatusCode(NotAuthorised), "Not authorised")
		return
	}

	connection := newConnection(ctx, s, socket, request)
	// Listed while it is open, so a notification reaches it — SPEC §6.2.
	s.listeners.Store(connection, connection)
	defer s.listeners.Delete(connection)
	connection.serve(ctx)
}

// connection is one socket and the subscriptions open on it.
type connection struct {
	// ctx is the connection's own life, the only one a write is bound to: a
	// write whose context ends closes the socket, every subscription with it.
	ctx    context.Context
	server *Server
	socket *websocket.Conn
	// opening is the request that opened the socket: who is asking, for a
	// SourceWithContext - SPEC §5.5.
	opening *http.Request

	// Writes are serialised: several subscriptions publish from their own
	// goroutines, and a WebSocket has one frame at a time.
	writing sync.Mutex

	// changing is held while the subscriptions change, from reading a query to
	// opening what it asks for. A renewal then waits for a subscribe that read
	// its query just before, and renews it too - SPEC §3.5.
	changing      sync.Mutex
	subscriptions map[string]subscription
	// refusals are the errors of a renewal not written yet. Subscribing under
	// the id again, or closing it, drops one: it would come after its time.
	refusals map[string]context.CancelFunc
}

// subscription is what is open under one id.
type subscription struct {
	// asked is the frame as it was received, to be read again by a renewal.
	asked subscribeFrame
	stop  func()
}

// Notify tells every open connection that something happened — SPEC §6.2.
//
// An event, not a window: nothing here is applied to a list, and a client that
// does not know the topic ignores it. Who receives one is the server's
// business, which here means everybody it is talking to.
func (s *Server) Notify(ctx context.Context, topic string, payload any) {
	frame := Envelope{Event: NotifyEvent, Data: mustMarshal(notifyFrame{Topic: topic, Payload: payload})}
	s.listeners.Range(func(_, value any) bool {
		connection, ok := value.(*connection)
		if !ok {
			return true
		}
		if err := connection.send(ctx, frame); err != nil {
			s.logger.Warn("could not notify", "topic", topic, "error", err)
		}
		return true
	})
}

// Renew reads every open subscription again as if it had just been opened, or
// those of the topics named - SPEC §3.5.
//
// For when what a caller may see has changed, rather than the rows: each source
// is asked ReadQuery again, with the request that opened the socket, and the
// client gets a fresh snapshot. A query it now refuses closes that subscription,
// with an error. Call it once the new rights can be read.
//
// What ReadQuery looks up has to be in the query and in its Key: a source that
// only looks it up in Read may be answered by a shared read. The request itself
// is as old as the socket, and so are the roles of its token.
//
// It returns once every query was read again. ctx bounds that wait and not the
// work: a renewal that stopped halfway would leave some lists on the old rights.
// It must not be called from a ReadQuery.
func (s *Server) Renew(ctx context.Context, topics ...string) {
	var renewing sync.WaitGroup
	s.listeners.Range(func(_, value any) bool {
		connection, ok := value.(*connection)
		if !ok {
			return true
		}
		renewing.Add(1)
		// Each on its own: a source slow to answer for one caller must not hold
		// the others on rights they no longer have.
		go func() {
			defer renewing.Done()
			connection.renew(topics)
		}()
		return true
	})

	done := make(chan struct{})
	go func() {
		renewing.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

func newConnection(ctx context.Context, server *Server, socket *websocket.Conn, opening *http.Request) *connection {
	return &connection{ctx: ctx, server: server, socket: socket, opening: opening, subscriptions: map[string]subscription{},
		refusals: map[string]context.CancelFunc{}}
}

func (c *connection) serve(ctx context.Context) {
	defer c.closeAll()
	defer c.socket.CloseNow() //nolint:errcheck // nothing useful to do about it

	for {
		_, data, err := c.socket.Read(ctx)
		if err != nil {
			return
		}

		var envelope Envelope
		if json.Unmarshal(data, &envelope) != nil {
			// Unreadable: ignored, and the socket stays up (SPEC §2).
			continue
		}

		switch envelope.Event {
		case SubscribeEvent:
			c.onSubscribe(envelope.Data)
		case UnsubscribeEvent:
			c.onUnsubscribe(envelope.Data)
		case CommandEvent:
			c.onCommand(ctx, envelope.Data)
		}
	}
}

func (c *connection) onSubscribe(data json.RawMessage) {
	var frame subscribeFrame
	if json.Unmarshal(data, &frame) != nil || frame.ID == "" {
		// No id, nothing to answer under: ignored in silence.
		return
	}

	c.changing.Lock()
	defer c.changing.Unlock()

	// One more, not one that moves: an open id keeps its place - SPEC §3.4.
	limit := c.server.options.MaxSubscriptionsPerConnection
	if _, moves := c.subscriptions[frame.ID]; !moves && limit > 0 && len(c.subscriptions) >= limit {
		c.refuse(frame.ID, fmt.Sprintf("Too many subscriptions on this connection: %d at most", limit))
		return
	}
	if err := c.open(frame); err != nil {
		c.refuse(frame.ID, err.Error())
	}
}

// renew reads the open subscriptions again, or those of some topics - SPEC §3.5.
func (c *connection) renew(topics []string) {
	c.changing.Lock()
	defer c.changing.Unlock()

	// Collected first: reopening one takes it out of the map and puts it back,
	// and a range over the map could then meet it twice.
	for _, open := range slices.Collect(maps.Values(c.subscriptions)) {
		if len(topics) > 0 && !slices.Contains(topics, open.asked.Topic) {
			continue
		}
		if err := c.reopen(open.asked); err != nil {
			c.close(open.asked.ID)
			c.refuseLater(open.asked.ID, err.Error())
		}
	}
}

// refuseLater writes a refusal without waiting for the socket: a client that
// stopped reading would otherwise hold whoever asked for the renewal. The caller
// holds changing.
func (c *connection) refuseLater(id, reason string) {
	ctx, cancel := context.WithCancel(c.ctx)
	c.refusals[id] = cancel
	go func() {
		_ = c.write(ctx, errorFrame{ID: id, Type: "error", Reason: reason})

		c.changing.Lock()
		defer c.changing.Unlock()
		// Not cancelled, so still the one the map holds.
		if ctx.Err() == nil {
			delete(c.refusals, id)
			cancel()
		}
	}()
}

// reopen is open for a renewal, which runs on no request's goroutine: nothing
// there recovers a ReadQuery that panics, and it would take the process along.
func (c *connection) reopen(asked subscribeFrame) (err error) {
	defer func() {
		if panicked := recover(); panicked != nil {
			c.server.logger.Error("reading a query again panicked", "topic", asked.Topic, "panic", panicked)
			err = errors.New("the query could not be read")
		}
	}()
	return c.open(asked)
}

func (c *connection) refuse(id, reason string) {
	_ = c.write(c.ctx, errorFrame{ID: id, Type: "error", Reason: reason})
}

// open starts what a frame asks for, in place of whatever is open under its id.
// An error leaves everything as it was. The caller holds changing.
func (c *connection) open(frame subscribeFrame) error {
	source := c.server.registry.Find(frame.Topic)
	if source == nil {
		return errors.New("No topic '" + frame.Topic + "'")
	}

	var query any
	var err error
	if withContext, ok := source.(contextual); ok {
		query, err = withContext.SourceWithContext.ReadQuery(frame.Query, c.opening)
	} else {
		query, err = source.ReadQuery(frame.Query)
	}
	if err != nil {
		return err
	}

	// Ends whatever was open under this id before building the new one: the
	// same id twice is a window that moved, and two live windows feeding one
	// list would interleave their frames into it.
	c.close(frame.ID)

	windows, leave := c.server.registry.watch(frame.Topic, source, query, frame.defersTotal())
	inner, cancel := context.WithCancel(c.ctx)
	c.subscriptions[frame.ID] = subscription{asked: frame, stop: func() {
		cancel()
		leave()
	}}

	go c.publish(inner, frame.ID, windows)
	return nil
}

// publish turns the source's windows into what this one subscription has not
// seen, and writes them.
//
// Per subscription rather than per window because only here is it known what
// actually went down the socket: a screen that joins mid-stream gets a
// snapshot, and its patches are computed against the rows it holds.
func (c *connection) publish(ctx context.Context, id string, windows <-chan Window) {
	var sent []Row
	first := true
	sequence := 0

	for {
		select {
		case <-ctx.Done():
			return
		case next, open := <-windows:
			if !open {
				return
			}
			sequence++
			var err error
			if first {
				err = c.write(ctx, snapshotOf(id, next, sequence))
				first = false
			} else {
				err = c.write(ctx, patchOf(id, sent, next, sequence))
			}
			if err != nil {
				return
			}
			sent = next.Rows
		}
	}
}

// onCommand does what was asked and answers exactly one ack — SPEC §6.1.
//
// Whatever happens: done, refused, or a name nothing handles. A client that
// hears nothing back cannot tell a slow write from a lost frame.
func (c *connection) onCommand(ctx context.Context, data json.RawMessage) {
	var frame commandFrame
	if err := json.Unmarshal(data, &frame); err != nil || frame.ID == "" {
		// No id, nothing to answer under — SPEC §2.1.
		return
	}

	command := c.server.registry.Command(frame.Name)
	if command == nil {
		c.answer(ctx, ackFrame{ID: frame.ID, OK: false, Reason: "No command '" + frame.Name + "'"})
		return
	}

	result, err := command(ctx, frame.Payload)
	if err != nil {
		c.server.logger.Warn("command refused", "name", frame.Name, "error", err)
		c.answer(ctx, ackFrame{ID: frame.ID, OK: false, Reason: err.Error()})
		return
	}
	c.answer(ctx, ackFrame{ID: frame.ID, OK: true, Result: result})
}

func (c *connection) answer(ctx context.Context, frame ackFrame) {
	if err := c.send(ctx, Envelope{Event: AckEvent, Data: mustMarshal(frame)}); err != nil {
		c.server.logger.Warn("could not acknowledge", "id", frame.ID, "error", err)
	}
}

func (c *connection) onUnsubscribe(data json.RawMessage) {
	var frame unsubscribeFrame
	if json.Unmarshal(data, &frame) != nil || frame.ID == "" {
		return
	}
	c.changing.Lock()
	defer c.changing.Unlock()
	c.close(frame.ID)
}

// close ends what is open under an id, if anything. The caller holds changing.
func (c *connection) close(id string) {
	if drop, refused := c.refusals[id]; refused {
		delete(c.refusals, id)
		drop()
	}
	if open, found := c.subscriptions[id]; found {
		delete(c.subscriptions, id)
		open.stop()
	}
}

func (c *connection) closeAll() {
	c.changing.Lock()
	defer c.changing.Unlock()
	for id := range c.subscriptions {
		c.close(id)
	}
}

// write sends one update frame, in the envelope every push travels in.
func (c *connection) write(ctx context.Context, frame any) error {
	return c.send(ctx, Envelope{Event: UpdateEvent, Data: mustMarshal(frame)})
}

// send is the one place a frame reaches the socket, whatever its event.
//
// Writes are serialised here rather than by whoever calls: a subscription
// publishing, an acknowledgement and a notification are three goroutines, and a
// WebSocket does not take two writers at once.
//
// ctx says whether the frame is still wanted - a subscription closed while it
// waited for its turn sends nothing - but never bounds the write itself: the
// socket would close on it, and take every other subscription along (a window
// that moves closes the previous subscription under the same id).
func (c *connection) send(ctx context.Context, envelope Envelope) error {
	c.writing.Lock()
	defer c.writing.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	return writeFrame(c.ctx, c.socket, envelope)
}

func writeFrame(ctx context.Context, socket *websocket.Conn, envelope Envelope) error {
	payload, err := json.Marshal(envelope)
	if err != nil {
		return err
	}
	return socket.Write(ctx, websocket.MessageText, payload)
}

func mustMarshal(value any) json.RawMessage {
	payload, err := json.Marshal(value)
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return payload
}
