//! The diff: what one client has not seen yet (SPEC §5.2, §5.3).

use std::collections::{HashMap, HashSet};
use std::fmt::Write;

use crate::protocol::{PatchFrame, Row, SnapshotFrame, Window};

/// The first frame on a subscription: the window as it stands.
pub(crate) fn snapshot_of<'a>(id: &'a str, window: &'a Window, sequence: u64) -> SnapshotFrame<'a> {
    SnapshotFrame {
        id,
        kind: "snapshot",
        rows: &window.rows,
        total: window.total,
        pivot: window.pivot,
        sequence,
    }
}

/// What one client has not seen yet.
///
/// `updated_at` is the version: a row whose stamp is unchanged is the same row,
/// whatever moved around it, so an unchanged row is not re-sent because the one
/// above it left the window. It is in `order`, which is enough to place it.
///
/// The rule that catches implementations out is the one about versions, not
/// this function: a row carrying a value derived from the clock has to fold
/// that value into its version, or the comparison below calls it unchanged and
/// it is never sent again.
pub(crate) fn patch_of<'a>(
    id: &'a str,
    before: &'a [Row],
    after: &'a Window,
    sequence: u64,
) -> PatchFrame<'a> {
    let held: HashMap<&str, &str> = before
        .iter()
        .map(|row| (row.id.as_str(), row.updated_at.as_str()))
        .collect();
    let kept: HashSet<&str> = after.rows.iter().map(|row| row.id.as_str()).collect();

    let upserted = after
        .rows
        .iter()
        .filter(|row| held.get(row.id.as_str()) != Some(&row.updated_at.as_str()))
        .collect();
    let order = after.rows.iter().map(|row| row.id.as_str()).collect();
    let removed = before
        .iter()
        .map(|row| row.id.as_str())
        .filter(|id| !kept.contains(id))
        .collect();

    PatchFrame {
        id,
        kind: "patch",
        upserted,
        removed,
        order,
        total: after.total,
        pivot: after.pivot,
        sequence,
    }
}

/// Same rows, same order, same versions, same length, same pivot — or the
/// window moved.
///
/// Used to stay silent on a read that changed nothing (SPEC §5.3). Not an
/// optimisation: a source woken by a busy feed re-reads constantly, and a
/// screen repainting on every read is a screen nobody can use.
pub(crate) fn signature_of(window: &Window) -> String {
    let mut signature = String::new();
    let number = |value: Option<u64>| value.map_or_else(|| "-".to_owned(), |n| n.to_string());
    let _ = write!(
        signature,
        "{}:{}:",
        number(window.total),
        number(window.pivot)
    );
    for (index, row) in window.rows.iter().enumerate() {
        if index > 0 {
            signature.push(',');
        }
        // Lengths first: an id holding `@` or `,` cannot pass for two rows.
        let _ = write!(
            signature,
            "{}.{}@{}.{}",
            row.id.len(),
            row.id,
            row.updated_at.len(),
            row.updated_at
        );
    }
    signature
}

// The scenarios here mirror go/patch_test.go and packages/protocol, name for
// name. Two implementations of one protocol diverge through the cases nobody
// wrote down; writing the same ones again is what keeps them together.
#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str) -> Row {
        Row::new(id, "v1")
    }

    fn versioned(id: &str, version: &str) -> Row {
        Row::new(id, version)
    }

    fn ids(rows: &[&Row]) -> Vec<String> {
        rows.iter().map(|row| row.id.clone()).collect()
    }

    #[test]
    fn snapshot_carries_the_window_whole() {
        let window = Window::new(vec![row("a"), row("b")]).total(42).pivot(7);
        let frame = snapshot_of("w", &window, 1);

        assert_eq!((frame.kind, frame.id, frame.sequence), ("snapshot", "w", 1));
        assert_eq!(frame.rows.len(), 2);
        assert_eq!((frame.total, frame.pivot), (Some(42), Some(7)));
    }

    #[test]
    fn snapshot_leaves_total_and_pivot_unset() {
        let window = Window::new(vec![row("a")]);
        let written = serde_json::to_value(snapshot_of("w", &window, 1)).unwrap();

        assert!(written.get("total").is_none());
        assert!(written.get("pivot").is_none());
    }

    #[test]
    fn an_empty_window_is_an_empty_list_on_the_wire() {
        let window = Window::default();
        let written = serde_json::to_value(snapshot_of("w", &window, 1)).unwrap();

        assert_eq!(written["rows"], serde_json::json!([]));
    }

    #[test]
    fn patch_upserts_a_row_that_was_not_there() {
        let before = [row("a")];
        let after = Window::new(vec![row("a"), row("b")]);
        let frame = patch_of("w", &before, &after, 2);

        assert_eq!(ids(&frame.upserted), ["b"]);
        assert!(frame.removed.is_empty());
        assert_eq!(frame.order, ["a", "b"]);
    }

    #[test]
    fn patch_upserts_a_row_whose_version_changed() {
        let before = [versioned("a", "v1")];
        let after = Window::new(vec![versioned("a", "v2")]);
        let frame = patch_of("w", &before, &after, 2);

        assert_eq!(frame.upserted.len(), 1);
        assert_eq!(frame.upserted[0].updated_at, "v2");
    }

    // The rule an implementation gets wrong first: a row that only moved is in
    // `order` and nowhere else.
    #[test]
    fn patch_does_not_upsert_a_row_that_only_moved() {
        let before = [row("a"), row("b")];
        let after = Window::new(vec![row("b"), row("a")]);
        let frame = patch_of("w", &before, &after, 2);

        assert!(frame.upserted.is_empty());
        assert!(frame.removed.is_empty());
        assert_eq!(frame.order, ["b", "a"]);
    }

    #[test]
    fn patch_removes_what_left_the_window() {
        let before = [row("a"), row("b")];
        let after = Window::new(vec![row("a")]);
        let frame = patch_of("w", &before, &after, 2);

        assert_eq!(frame.removed, ["b"]);
        assert!(frame.upserted.is_empty());
    }

    #[test]
    fn patch_empties_the_window() {
        let before = [row("a"), row("b")];
        let after = Window::default();
        let frame = patch_of("w", &before, &after, 2);

        assert_eq!(frame.removed, ["a", "b"]);
        assert!(frame.order.is_empty());
    }

    #[test]
    fn patch_says_nothing_when_nothing_changed() {
        let before = [row("a"), row("b")];
        let after = Window::new(vec![row("a"), row("b")]);
        let frame = patch_of("w", &before, &after, 2);

        assert!(frame.upserted.is_empty());
        assert!(frame.removed.is_empty());
    }

    #[test]
    fn patch_carries_total_and_pivot() {
        let after = Window::new(vec![row("a")]).total(9).pivot(3);
        let frame = patch_of("w", &[], &after, 2);

        assert_eq!((frame.total, frame.pivot), (Some(9), Some(3)));
    }

    #[test]
    fn patch_handles_a_window_sliding() {
        let before = [row("c"), row("d"), row("e")];
        let after = Window::new(vec![row("a"), row("b"), row("c")]);
        let frame = patch_of("w", &before, &after, 2);

        assert_eq!(ids(&frame.upserted), ["a", "b"]);
        assert_eq!(frame.removed, ["d", "e"]);
    }

    #[test]
    fn signature_is_the_same_for_two_identical_windows() {
        let one = Window::new(vec![row("a"), row("b")]).total(2);
        let two = Window::new(vec![row("a"), row("b")]).total(2);

        assert_eq!(signature_of(&one), signature_of(&two));
    }

    #[test]
    fn signature_differs_on_version_order_total_and_pivot() {
        let base = Window::new(vec![versioned("a", "v1"), row("b")])
            .total(10)
            .pivot(1);

        for (name, other) in [
            (
                "version",
                Window::new(vec![versioned("a", "v2"), row("b")])
                    .total(10)
                    .pivot(1),
            ),
            (
                "order",
                Window::new(vec![row("b"), versioned("a", "v1")])
                    .total(10)
                    .pivot(1),
            ),
            (
                "total",
                Window::new(vec![versioned("a", "v1"), row("b")])
                    .total(11)
                    .pivot(1),
            ),
            // Read from the clock on some sources, and moving with no row being
            // written: a signature that ignored it would publish nothing.
            (
                "pivot",
                Window::new(vec![versioned("a", "v1"), row("b")])
                    .total(10)
                    .pivot(2),
            ),
            (
                "no total",
                Window::new(vec![versioned("a", "v1"), row("b")]).pivot(1),
            ),
        ] {
            assert_ne!(signature_of(&base), signature_of(&other), "{name}");
        }
    }

    #[test]
    fn signature_cannot_be_fooled_by_separators_in_an_id() {
        let one = Window::new(vec![versioned("a@v1,b", "v1")]);
        let two = Window::new(vec![versioned("a", "v1"), versioned("b", "v1")]);

        assert_ne!(signature_of(&one), signature_of(&two));
    }
}
