//! The vocabulary of the wire: rows, windows, and the frames that carry them.

use serde::Serialize;
use serde::ser::SerializeMap;
use serde_json::{Map, Value};

/// Opens a subscription, or moves an open one — client to server.
pub const SUBSCRIBE_EVENT: &str = "subscribe";
/// Closes a subscription — client to server.
pub const UNSUBSCRIBE_EVENT: &str = "unsubscribe";
/// A snapshot, a patch or an error — server to client.
pub const UPDATE_EVENT: &str = "update";
/// Asks for something to be done — client to server, level 2 (SPEC §6.1).
pub const COMMAND_EVENT: &str = "command";
/// The one answer a command gets — server to client, level 2 (SPEC §6.1).
pub const ACK_EVENT: &str = "ack";
/// An event, not a window — server to client, level 2 (SPEC §6.2).
pub const NOTIFY_EVENT: &str = "notify";

/// RFC 6455 policy violation: the socket opened, the caller may not use it.
pub const NOT_AUTHORISED: u16 = 1008;

/// One row of a window: an id, a version, and what it shows.
///
/// On the wire it is one flat object — `id`, `updatedAt` and the fields of
/// [`Row::data`] side by side.
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    /// Unique within a window.
    pub id: String,

    /// The version of this row. It changes whenever anything the row shows
    /// changes.
    ///
    /// Not necessarily a timestamp: a row carrying a value derived from the
    /// clock has to fold that value in, otherwise the server believes the row
    /// unchanged and never sends it again. See SPEC §5.1.
    pub updated_at: String,

    /// What the row actually shows. A field named `id` or `updatedAt` here is
    /// not written: the two above are.
    pub data: Map<String, Value>,
}

impl Row {
    /// A row with nothing to show but its id and version.
    pub fn new(id: impl Into<String>, updated_at: impl Into<String>) -> Self {
        Row {
            id: id.into(),
            updated_at: updated_at.into(),
            data: Map::new(),
        }
    }

    /// The same row, showing one more field.
    pub fn with(mut self, field: impl Into<String>, value: impl Into<Value>) -> Self {
        self.data.insert(field.into(), value.into());
        self
    }

    /// A row showing the fields of `value`, which must serialise to an object.
    pub fn of(
        id: impl Into<String>,
        updated_at: impl Into<String>,
        value: &impl Serialize,
    ) -> Result<Self, serde_json::Error> {
        let data = match serde_json::to_value(value)? {
            Value::Object(map) => map,
            other => {
                return Err(serde::ser::Error::custom(format!(
                    "a row is an object, not {other}"
                )));
            }
        };
        Ok(Row {
            id: id.into(),
            updated_at: updated_at.into(),
            data,
        })
    }
}

impl Serialize for Row {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        for (field, value) in &self.data {
            if field != "id" && field != "updatedAt" {
                map.serialize_entry(field, value)?;
            }
        }
        map.serialize_entry("id", &self.id)?;
        map.serialize_entry("updatedAt", &self.updated_at)?;
        map.end()
    }
}

/// What a source answers with: a window of rows, and what it is a window of.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Window {
    pub rows: Vec<Row>,

    /// The length the window is a page of. `None` when the source does not
    /// page.
    pub total: Option<u64>,

    /// An index in the whole list the source points the client at.
    ///
    /// A number and nothing more — neither side interprets it. A departure
    /// board uses it for the boundary between what has left and what has not:
    /// a position a client holding one page cannot work out from its rows.
    pub pivot: Option<u64>,
}

impl Window {
    /// A window of these rows, neither paged nor pointed.
    pub fn new(rows: Vec<Row>) -> Self {
        Window {
            rows,
            total: None,
            pivot: None,
        }
    }

    /// The same window, as a page of a list `total` rows long.
    pub fn total(mut self, total: u64) -> Self {
        self.total = Some(total);
        self
    }

    /// The same window, pointing at `pivot` in the whole list.
    pub fn pivot(mut self, pivot: u64) -> Self {
        self.pivot = Some(pivot);
        self
    }
}

/// How every frame travels, both ways.
#[derive(Serialize)]
pub(crate) struct Envelope<'a, T> {
    pub event: &'a str,
    pub data: T,
}

/// The first frame on a subscription: the window as it stands.
#[derive(Debug, Serialize)]
pub(crate) struct SnapshotFrame<'a> {
    pub id: &'a str,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub rows: &'a [Row],
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pivot: Option<u64>,
    pub sequence: u64,
}

/// Every frame after that.
///
/// `order` carries the whole window's ids, not only the changed ones: the sort
/// key belongs to the source, and reproducing it client-side would be a second
/// implementation free to disagree.
#[derive(Debug, Serialize)]
pub(crate) struct PatchFrame<'a> {
    pub id: &'a str,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub upserted: Vec<&'a Row>,
    pub removed: Vec<&'a str>,
    pub order: Vec<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pivot: Option<u64>,
    pub sequence: u64,
}

/// Sent when a subscription cannot be opened, and before a refused socket is
/// closed (with the id `connection`).
#[derive(Debug, Serialize)]
pub(crate) struct ErrorFrame<'a> {
    pub id: &'a str,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub reason: &'a str,
}

impl<'a> ErrorFrame<'a> {
    pub fn new(id: &'a str, reason: &'a str) -> Self {
        ErrorFrame {
            id,
            kind: "error",
            reason,
        }
    }
}

/// The one answer a command gets, whatever happened.
///
/// `result` is deliberately not the new state of anything: a list a command
/// changed is republished by its own subscription.
#[derive(Debug, Serialize)]
pub(crate) struct AckFrame<'a> {
    pub id: &'a str,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// An event, not a window. Nothing to apply.
#[derive(Debug, Serialize)]
pub(crate) struct NotifyFrame<'a> {
    pub topic: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<&'a Value>,
}

/// One frame, as the text that goes on the socket.
pub(crate) fn text_of<T: Serialize>(event: &str, data: T) -> String {
    serde_json::to_string(&Envelope { event, data })
        // Every frame here is made of strings, numbers and JSON values: it
        // cannot fail to serialise.
        .unwrap_or_else(|_| format!(r#"{{"event":"{event}","data":{{}}}}"#))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_row_is_one_flat_object() {
        let row = Row::new("a", "v1").with("name", "orders").with("depth", 3);
        let written = serde_json::to_value(&row).unwrap();
        assert_eq!(
            written,
            json!({"id": "a", "updatedAt": "v1", "name": "orders", "depth": 3})
        );
    }

    #[test]
    fn a_row_keeps_its_own_id_and_version_over_its_data() {
        let row = Row::new("a", "v1")
            .with("id", "forged")
            .with("updatedAt", "v0");
        let written = serde_json::to_string(&row).unwrap();
        assert_eq!(written.matches("\"id\"").count(), 1);
        assert_eq!(
            serde_json::from_str::<Value>(&written).unwrap(),
            json!({"id": "a", "updatedAt": "v1"})
        );
    }

    #[test]
    fn a_row_is_made_of_a_struct() {
        #[derive(Serialize)]
        struct Queue {
            name: &'static str,
            depth: u32,
        }
        let row = Row::of(
            "q",
            "7",
            &Queue {
                name: "orders",
                depth: 2,
            },
        )
        .unwrap();
        assert_eq!(row.data["depth"], json!(2));
        assert!(Row::of("q", "7", &42).is_err());
    }
}
