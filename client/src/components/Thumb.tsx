import { useState, type ImgHTMLAttributes } from "react";

/**
 * A thumbnail that never shows the browser's broken-image icon.
 *
 * WebKit (the Topics pane) paints a failed <img> as a "?" box plus its alt text. A thumbnail
 * request can fail transiently (the server renders it on first ask), so on error it is asked
 * again once with a cache-busting param, and if that fails too a neutral box takes its place.
 */
export function Thumb({
  src,
  className = "",
  style,
  onError,
  ...rest
}: Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & { src: string }) {
  // Tracked per src: a new src starts from a clean slate without an effect.
  const [fail, setFail] = useState<{ src: string; count: number }>({ src, count: 0 });
  const count = fail.src === src ? fail.count : 0;

  if (count >= 2) {
    // Square by default so a box sized by height alone (h-14) still has a width.
    return <span aria-hidden className={`${className} block bg-neutral-800`} style={{ aspectRatio: "1", ...style }} />;
  }
  return (
    <img
      {...rest}
      src={count === 1 ? `${src}${src.includes("?") ? "&" : "?"}retry=1` : src}
      className={className}
      style={style}
      onError={(e) => {
        setFail({ src, count: count + 1 });
        onError?.(e);
      }}
    />
  );
}
