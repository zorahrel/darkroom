/**
 * One row of the inspector: a label column of fixed width and the controls. Every section
 * (piece, speed, curve, in/out) uses this, so all controls start on the same column; the
 * audit of 19/12 found three different starts (12, 116 and 179 px) in one panel.
 */
export const LABEL_W = 96;
export const LABEL_GAP = 8;
/** Where the controls start, for content that is not a Row (the preset menu). */
export const CONTROLS_X = LABEL_W + LABEL_GAP;

export default function Row({ label, children, hint, top = false, testId }: {
  label: string;
  children: React.ReactNode;
  hint?: string;
  /** Label on the first line of a tall control (the graph) instead of centred. */
  top?: boolean;
  testId?: string;
}) {
  return (
    <div className={`flex ${top ? "items-start" : "items-center"} py-1 text-[11px]`} style={{ gap: LABEL_GAP }}
         title={hint} data-testid={testId}>
      <span className={`shrink-0 text-neutral-400 ${top ? "pt-0.5" : ""}`} style={{ width: LABEL_W }}>{label}</span>
      <div className="flex items-center gap-1.5 flex-wrap min-w-0 flex-1">{children}</div>
    </div>
  );
}
