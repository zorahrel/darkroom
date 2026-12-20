# Dragon speed rules as anchor options

The hand-drawn dragon curve rules become options of the anchor solver (`retime`):

- `rampIn` (seconds): the first rise enters softly, then holds its level up to the hit.
- `lead` (per anchor, frames): the clip mark falls that many frames before its music mark, and the snap back to 1x settles before it.
- `minSpeed`: no stretch of the piece below this speed (1 = never below natural).
- `end` (music mark): the piece ends on it with the whole clip; when the clip would need less than `minSpeed`, the piece stops early instead.

Proof: `tests/edit-marks.test.ts`, one case per option plus the rev 213 recompute within 1% of the v9 curve.
