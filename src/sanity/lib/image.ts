import { createImageUrlBuilder, type SanityImageSource } from "@sanity/image-url";
import { dataset, projectId } from "../env";

const builder = projectId ? createImageUrlBuilder({ projectId, dataset }) : null;

export function isSanityCdnUrl(src: string) {
  return src.startsWith("https://cdn.sanity.io/") || src.startsWith("http://cdn.sanity.io/");
}

// Pages load every CMS image from our own copy in public/cms-images
// (scripts/download-cms-images.ts), so readers do not use up Sanity's quota. An
// image too new to be there is passed through from Sanity (next.config.ts).
const LOCAL_IMAGES = "/cms-images/";

/** CMS images skip the Next optimizer, so it never has to decode AVIF. */
export function isCmsImageUrl(src: string) {
  return src.startsWith(LOCAL_IMAGES) || isSanityCdnUrl(src);
}

function servedUrl(url: string) {
  if (!isSanityCdnUrl(url)) return url;
  try {
    const path = new URL(url).pathname;
    return `${LOCAL_IMAGES}${path.slice(path.lastIndexOf("/") + 1)}`;
  } catch {
    return url;
  }
}

export function sanityImageUrl(source: unknown, width = 1200): string | undefined {
  if (!source) return undefined;
  if (typeof source === "string") {
    if (source.startsWith("https://") || source.startsWith("http://")) {
      return servedUrl(source);
    }
    return undefined;
  }
  if (typeof source !== "object") return undefined;
  if (builder) {
    try {
      const url = builder.image(source as SanityImageSource).width(width).auto("format").url();
      if (url) return servedUrl(url);
    } catch {
      // Source may already be a resolved CDN URL from GROQ (src / url).
    }
  }
  const row = source as Record<string, unknown>;
  for (const value of [row.src, row.url]) {
    if (typeof value === "string" && (value.startsWith("https://") || value.startsWith("http://"))) {
      return servedUrl(value);
    }
  }
  return undefined;
}
