import { forwardRef, memo } from "react";

const DEFAULT_BREAKPOINTS = [160, 240, 320, 480, 640, 800, 960, 1280];

function sourcePath(src) {
  if (!src || typeof src !== "string") return src;
  return src.split(/[?#]/, 1)[0];
}

function ipxUrl(path, quality, width) {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const modifiers = width ? `w_${width},q_${quality},f_auto` : `q_${quality},f_auto`;
  return `/_ipx/${modifiers}${normalized}`;
}

export const OptimizedImage = memo(forwardRef(function OptimizedImage({
  src,
  alt = "",
  sizes = "100vw",
  breakpoints = DEFAULT_BREAKPOINTS,
  quality = 80,
  priority = false,
  loading,
  decoding,
  fetchPriority,
  ...props
}, ref) {
  const normalizedSource = sourcePath(src);
  const resolvedLoading = loading || (priority ? "eager" : "lazy");
  const resolvedDecoding = decoding || (priority ? "sync" : "async");
  const resolvedFetchPriority = fetchPriority || (priority ? "high" : undefined);

  if (!normalizedSource || normalizedSource.startsWith("data:") || normalizedSource.startsWith("blob:")) {
    return (
      <img
        ref={ref}
        src={src}
        alt={alt}
        sizes={sizes}
        loading={resolvedLoading}
        decoding={resolvedDecoding}
        fetchPriority={resolvedFetchPriority}
        {...props}
      />
    );
  }

  // The wardrobe's own images: the server resizes them to a WebP preview with ?w=, instead of sending the full PNG.
  if (normalizedSource.startsWith("/api/")) {
    const separator = src.includes("?") ? "&" : "?";
    const sized = (width) => `${src}${separator}w=${width}`;
    return (
      <img
        ref={ref}
        src={sized(breakpoints[breakpoints.length - 1])}
        srcSet={breakpoints.map((width) => `${sized(width)} ${width}w`).join(", ")}
        alt={alt}
        sizes={sizes}
        loading={resolvedLoading}
        decoding={resolvedDecoding}
        fetchPriority={resolvedFetchPriority}
        {...props}
      />
    );
  }

  return (
    <img
      ref={ref}
      src={ipxUrl(normalizedSource, quality)}
      srcSet={breakpoints.map((width) => `${ipxUrl(normalizedSource, quality, width)} ${width}w`).join(", ")}
      alt={alt}
      sizes={sizes}
      loading={resolvedLoading}
      decoding={resolvedDecoding}
      fetchPriority={resolvedFetchPriority}
      {...props}
    />
  );
}));
