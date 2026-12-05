// Its own module so tests can mock it. A wire-format constant: changing it
// breaks every previously encrypted bundle and share link.
export const PBKDF2_ITERATIONS = 3_000_000
