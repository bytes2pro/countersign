/** Small shared pieces: the guilloche band, marks and the status stamp. */
import { Fragment, type ReactNode } from "react";

/** The fine interwoven line work printed on cheques, drawn from a few sine waves. */
export function Guilloche() {
  const wave = (i: number) => {
    let d = "";
    for (let x = 0; x <= 600; x += 4) {
      const y =
        24 +
        15 * Math.sin((x / 600) * Math.PI * 14 + (i * Math.PI) / 7) * Math.cos((x / 600) * Math.PI * 3 + i / 3);
      d += `${x === 0 ? "M" : "L"}${x} ${y.toFixed(1)}`;
    }
    return d;
  };
  return (
    <svg className="guilloche" viewBox="0 0 600 48" preserveAspectRatio="none" aria-hidden="true">
      {Array.from({ length: 12 }, (_, i) => (
        <path key={i} d={wave(i)} />
      ))}
    </svg>
  );
}

export function Mark() {
  return (
    <svg className="mark" viewBox="0 0 32 24" aria-hidden="true">
      <path d="M2 12c3-9 6-9 6-2s3 6 5-1 4-6 4 0 4 4 12-4" />
      <path d="M2 21h28" className="mark-line" />
    </svg>
  );
}

const ICONS = {
  check: "M3 8.5l3.2 3.2L13 4.8",
  cross: "M4 4l8 8M12 4l-8 8",
  warn: "M8 2.5l6 11H2zM8 6.5v3.2M8 11.8v.2",
  clip: "M11 7l-4.2 4.2a2 2 0 01-2.8-2.8L9 3.4a1.4 1.4 0 012 2L6.2 10.2",
  back: "M9.5 3.5L5 8l4.5 4.5",
};

export function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg className={`icon icon-${name}`} viewBox="0 0 16 16" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

export function Stamp({ tone, children }: { tone: "block" | "wait" | "done" | "check" | "off"; children: ReactNode }) {
  return <span className={`stamp stamp-${tone}`}>{children}</span>;
}

/** Let a long address wrap before the @ instead of in the middle of a word. */
export function Breakable({ text }: { text: string }) {
  return text.split("@").map((part, i) => (
    <Fragment key={i}>
      {i > 0 && (
        <>
          <wbr />@
        </>
      )}
      {part}
    </Fragment>
  ));
}
