package com.opendbclient.bridge.rpc;

import java.io.IOException;
import java.io.Reader;

/**
 * Reads newline-delimited protocol frames with a hard upper bound.
 *
 * <h2>Why not {@link java.io.BufferedReader#readLine()}</h2>
 *
 * <p>{@code readLine()} grows its buffer until it sees a newline and imposes no limit, so a peer
 * that simply never sends one can make the bridge allocate without bound. On the stdio channel that
 * is a local client bug at worst, but a {@code --listen} server accepts connections from anyone who
 * can reach the port, which makes unbounded allocation a denial of service.
 *
 * <p>Truncating an oversized frame instead would be worse than rejecting it: the remainder would be
 * dispatched as malformed JSON and answered with a parse error that points at the wrong problem.
 * This reader therefore reports the overrun and lets the owner close the connection.
 *
 * <h2>Why the limit counts characters, not bytes</h2>
 *
 * <p>The protocol is compact JSON; frame ids, method names and the boilerplate are ASCII, so one
 * UTF-16 char is one UTF-8 byte for everything that dominates a frame. Counting chars bounds the
 * allocation directly and avoids a separate byte counter; for non-ASCII content the real byte count
 * is larger, but every such frame is well past the point where accepting it is useful. The limit is
 * conservatively below the default JVM heap, so one hostile frame cannot trigger an OOM that would
 * take the whole bridge (and, in {@code --listen} mode, every tenant on it) down.
 *
 * <p>Not thread-safe by design: one {@link RpcServer} owns one reader, and only its serving thread
 * reads from it.
 */
public final class FrameReader {

    private final Reader reader;
    private final int maxFrameChars;

    /**
     * @param maxFrameChars hard cap on one frame; owned by {@link RpcServer} so the protocol's
     *                      limits live in one place, and injectable so the boundary is testable
     *                      without pushing megabytes through a pipe
     */
    FrameReader(Reader reader, int maxFrameChars) {
        this.reader = reader;
        this.maxFrameChars = maxFrameChars;
    }

    public int maxFrameChars() {
        return maxFrameChars;
    }

    /**
     * Reads one frame, consuming its trailing newline.
     *
     * @return the frame without the terminator; {@code null} only at end of stream with nothing
     *         buffered. A final frame with no terminating newline is still returned, matching the
     *         lenient end-of-stream behaviour the previous {@code readLine()} had.
     * @throws FrameTooLongException when the frame exceeds the limit. The stream position is then
     *         undefined - the rest of the frame is still unread - so the caller must tear the
     *         connection down rather than try to resynchronise.
     */
    public String readFrame() throws IOException {
        StringBuilder frame = new StringBuilder(128);
        while (true) {
            int next = reader.read();
            if (next < 0) {
                return frame.isEmpty() ? null : frame.toString();
            }
            char current = (char) next;
            if (current == '\n') {
                int length = frame.length();
                // Tolerate CRLF. The extension writes '\n', but the bridge is also driven by hand
                // and through other clients; a stray '\r' would make the JSON parser reject an
                // otherwise valid frame.
                if (length > 0 && frame.charAt(length - 1) == '\r') {
                    frame.setLength(length - 1);
                }
                return frame.toString();
            }
            if (frame.length() >= maxFrameChars) {
                // Stop before allocating past the cap. The caller closes the connection, so the
                // remainder of the oversized frame is never read or retained.
                throw new FrameTooLongException(maxFrameChars);
            }
            frame.append(current);
        }
    }

    /** Raised when a single frame exceeds the reader's limit. */
    public static final class FrameTooLongException extends IOException {

        FrameTooLongException(int maxFrameChars) {
            super("frame exceeds the " + maxFrameChars + " character limit");
        }
    }
}
