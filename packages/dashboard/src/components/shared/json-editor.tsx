/**
 * A JSON textarea with syntax colouring: a transparent-text textarea over a
 * highlighted mirror, scroll-synced, so editing stays a plain textarea and the
 * colours are only paint. The token colours match `JsonViewer`, so a payload
 * reads the same whether it is being shown or being written.
 *
 * The two layers must wrap identically or the paint drifts off the caret,
 * which is why both carry the same font, padding, whitespace, and overflow
 * wrapping, and why the mirror ends with an extra newline: a textarea gives a
 * trailing empty line a height of its own.
 */
import { useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";

const TOKEN_RE =
  /("(?:[^"\\\n]|\\.)*"?)(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false)\b|\b(null)\b/g;

/** The value tokenized into coloured spans. Plain text passes through unstyled. */
function highlight(source: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  TOKEN_RE.lastIndex = 0;
  for (let m = TOKEN_RE.exec(source); m !== null; m = TOKEN_RE.exec(source)) {
    if (m.index > last) out.push(source.slice(last, m.index));
    const [, str, colon, num, bool, nil] = m;
    if (str !== undefined) {
      out.push(
        <span key={key++} className={colon !== undefined ? "text-primary" : "text-status-active"}>
          {str}
        </span>
      );
      if (colon !== undefined) out.push(colon);
    } else if (num !== undefined) {
      out.push(
        <span key={key++} className="text-status-success">
          {num}
        </span>
      );
    } else if (bool !== undefined) {
      out.push(
        <span key={key++} className="text-status-warning">
          {bool}
        </span>
      );
    } else if (nil !== undefined) {
      out.push(
        <span key={key++} className="italic text-muted-foreground">
          {nil}
        </span>
      );
    }
    last = m.index + m[0].length;
  }
  if (last < source.length) out.push(source.slice(last));
  return out;
}

const SHARED = "px-3 py-2 font-mono text-xs leading-relaxed [overflow-wrap:anywhere]";

export function JsonEditor({
  value,
  onChange,
  placeholder,
  ariaLabel,
  className,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  /** Sizing for the whole editor, such as `min-h-32 flex-1`. */
  className?: string;
}) {
  const mirror = useRef<HTMLPreElement>(null);

  return (
    <div
      className={cn(
        "relative flex min-h-0 border border-input bg-transparent focus-within:outline-none",
        className
      )}
    >
      <pre
        ref={mirror}
        aria-hidden
        className={cn(
          SHARED,
          "pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap"
        )}
      >
        {highlight(value)}
        {"\n"}
      </pre>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onScroll={(e) => {
          const el = mirror.current;
          if (el === null) return;
          el.scrollTop = e.currentTarget.scrollTop;
          el.scrollLeft = e.currentTarget.scrollLeft;
        }}
        spellCheck={false}
        aria-label={ariaLabel}
        placeholder={placeholder}
        className={cn(
          SHARED,
          "relative w-full flex-1 resize-none bg-transparent text-transparent caret-foreground placeholder:text-muted-foreground/60 focus-visible:outline-none"
        )}
      />
    </div>
  );
}
