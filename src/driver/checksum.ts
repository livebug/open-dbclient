/**
 * Parsing for Maven Central's `.sha1` sidecar files.
 *
 * The sidecar normally holds just the 40-character hex digest, but some mirrors append the artifact
 * name or whitespace. Accept those forms and reject anything without a complete digest, so a
 * truncated checksum can never silently disable verification.
 */
export function parseMavenSha1(text: string): string | undefined {
  const match = /(?:^|[^0-9a-fA-F])([0-9a-fA-F]{40})(?![0-9a-fA-F])/.exec(text);
  return match?.[1]?.toLowerCase();
}
