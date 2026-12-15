const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford base32, lowercase

/** Time-sortable id: 10 chars of millisecond time + 8 random chars. */
export function newId(prefix: string): string {
  let t = Date.now();
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let rand = "";
  for (const b of bytes) rand += ALPHABET[b % 32];
  return `${prefix}-${time}${rand}`;
}

export function shortId(id: string): string {
  // prefix + last 6 chars: enough to be unique in practice, easy to type
  const dash = id.indexOf("-");
  return dash >= 0 ? `${id.slice(0, dash)}-${id.slice(-6)}` : id.slice(-6);
}
