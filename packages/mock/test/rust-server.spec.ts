import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Conversation, scenariosFor } from '../src/index';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Wire } from '../src/conformance';

/**
 * The Rust server, put through the very same scenarios as the in-memory,
 * NestJS, Go and Quarkus ones.
 *
 * The fixture it drives is `rust/examples/conformance.rs`: the three sources
 * the scenarios expect, the two commands, and a `/touch` endpoint to make the
 * data move, served through the crate's axum adapter. Built by cargo, then run
 * as a binary - the same reason as for Go: a `cargo run` parent would outlive
 * the kill and keep jest waiting.
 *
 * Skipped where cargo is not installed - a front-end developer should not need
 * a Rust toolchain to run the TypeScript tests.
 */
const RUST_DIR = join(__dirname, '../../../rust');
const hasCargo = existsSync(join(RUST_DIR, 'Cargo.toml')) && which('cargo');

function which(command: string): boolean {
  try {
    require('node:child_process').execSync(`command -v ${command}`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

(hasCargo ? describe : describe.skip)('conformance: the Rust server', () => {
  let server: ChildProcessWithoutNullStreams;
  let address: string;

  beforeAll(async () => {
    execFileSync('cargo', ['build', '--example', 'conformance', '--features', 'axum'], { cwd: RUST_DIR, stdio: 'ignore' });
    const binary = join(RUST_DIR, 'target/debug/examples/conformance');
    server = spawn(binary, ['--addr', '127.0.0.1:0'], { cwd: RUST_DIR });
    address = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the Rust server did not start')), 20_000);
      server.stdout.on('data', (chunk: Buffer) => {
        const found = /listening (\S+)/.exec(chunk.toString());
        if (found) {
          clearTimeout(timer);
          resolve(`ws://${found[1]}/ws`);
        }
      });
      server.on('error', reject);
    });
  }, 600_000);

  afterAll(() => {
    server?.kill();
  });

  /** A connection opened by that caller (SPEC §5.5: `?caller=` of the upgrade request). */
  function wireOf(caller = 'alice'): Wire {
    const socket = new WebSocket(`${address}?caller=${encodeURIComponent(caller)}`);
    return {
      ready: new Promise<void>((resolve, reject) => {
        socket.once('open', () => resolve());
        socket.once('error', reject);
      }),
      send: (frame) => socket.send(frame),
      onFrame: (listener) => socket.on('message', (data: Buffer) => listener(data.toString())),
      touch: async () => {
        // Another connection than the socket: without this, on a busy machine,
        // it overtakes the frame just sent.
        await new Promise((resolve) => setTimeout(resolve, 20));
        await fetch(`${address.replace('ws://', 'http://').replace('/ws', '')}/touch`, { method: 'POST' });
        await new Promise((resolve) => setTimeout(resolve, 80));
      },
      quiet: 250,
      close: () => socket.close(),
      as: (other) => wireOf(other),
    };
  }

  for (const scenario of scenariosFor(2)) {
    it(`${scenario.spec} ${scenario.name}`, async () => {
      const wire = wireOf();
      const conversation = new Conversation(wire);
      await wire.ready;
      try {
        await scenario.run(conversation);
      } finally {
        wire.close?.();
      }
    });
  }
});
