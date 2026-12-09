/**
 * The public URL for metadata and crawler files.
 * Netlify exposes `URL` during builds; `NEXT_PUBLIC_SITE_URL` can override it.
 */
const netlifyUrl = process.env.NETLIFY === "true" ? process.env.URL : undefined;

export const siteUrl =
  process.env.NEXT_PUBLIC_SITE_URL ?? netlifyUrl ?? "http://localhost:3000";
