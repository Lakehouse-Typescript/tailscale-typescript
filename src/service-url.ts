export function serviceURL(value: string, name: string) {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  // URL.search and URL.hash are empty even for a trailing '?' or '#'.
  if (
    url.username ||
    url.password ||
    url.href.includes("?") ||
    url.href.includes("#") ||
    !(url.protocol === "https:" || (local && url.protocol === "http:"))
  )
    throw new TypeError(
      `Use an HTTPS or loopback HTTP ${name} URL without credentials, query or fragment`,
    );
  return url.href.replace(/\/+$/, "");
}
