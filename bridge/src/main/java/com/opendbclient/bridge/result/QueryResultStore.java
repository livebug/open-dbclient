package com.opendbclient.bridge.result;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;

import com.opendbclient.bridge.json.Json;
import com.opendbclient.bridge.log.Log;
import com.opendbclient.bridge.rpc.Protocol;
import com.opendbclient.bridge.rpc.RpcException;

/**
 * Stores one query's rows on disk and serves pages from them.
 *
 * <h2>Why results do not stay in memory</h2>
 *
 * A {@code SELECT} against a real table routinely returns more than fits comfortably in the bridge's
 * heap, and the extension only ever displays a screenful at a time. Holding every row in memory to
 * serve a page of two hundred would trade a bounded cost for an unbounded one.
 *
 * <h2>Why paging does not scan from the start</h2>
 *
 * The naive spill-and-scan design makes page <em>n</em> cost O(n): reaching the last page of a
 * million-row result reads the whole file. A checkpoint is recorded every
 * {@value #CHECKPOINT_INTERVAL} rows holding the byte offset of that row, so a page seek costs one
 * file position plus at most {@value #CHECKPOINT_INTERVAL} line reads. For a million rows the index
 * is under four thousand entries - a few tens of kilobytes to make every page equally cheap.
 *
 * <h2>Why reads are absolutely positioned</h2>
 *
 * A {@link FileChannel} has a single mutable position. Paging and exporting the same result run on
 * different request threads, so one {@code channel.position(offset)} followed by {@code channel.read()}
 * lets the second reader continue from the first one's offset - silently returning rows from the wrong
 * place. Every read therefore names its position explicitly ({@code channel.read(buffer, position)}),
 * which needs no lock because the channel is only touched through absolute operations.
 *
 * <h2>Why readers are pinned</h2>
 *
 * Least-recently-used eviction and {@code query.close} can close a store while an export is still
 * streaming it. {@link #pin()} keeps the file alive; the last {@link #unpin()} performs the close that
 * was requested in the meantime. Without this the failure is an {@code IO_ERROR} halfway through a
 * file that looked like it was being written fine.
 *
 * <h2>Format</h2>
 *
 * One JSON array per line, UTF-8, newline-terminated. JSON Lines rather than a single array so rows
 * can be appended as they arrive and read back without parsing the whole document, and rather than a
 * binary format so a corrupted result can be inspected with the same tools as anything else. The one
 * value JSON cannot carry natively - a {@code byte[]} - is encoded as {@code {"$binary":"<base64>"}},
 * which survives the round trip exactly while keeping the row format readable.
 */
public final class QueryResultStore implements AutoCloseable {

    /** Rows between successive checkpoints. */
    public static final int CHECKPOINT_INTERVAL = 256;

    /** Size of the read buffer used when seeking to a checkpoint. */
    private static final int READ_BUFFER_BYTES = 64 * 1024;

    /** Object key marking an encoded byte array. Chosen to be impossible as a column name alone. */
    private static final String BINARY_KEY = "$binary";

    private final String queryId;
    private final String tenantId;
    private final Path dataFile;
    private final List<ResultColumn> columns;
    private final List<Checkpoint> checkpoints = new ArrayList<>();
    private final FileChannel channel;

    /** Guards the pin count and the close handshake; reads use absolute positions and need no lock. */
    private final Object closeLock = new Object();
    private int pins;
    private boolean closeRequested;

    private final long createdAtMillis;
    private volatile long lastAccessedMillis;
    private long rowCount;
    private long byteCount;
    private volatile boolean closed;

    public QueryResultStore(String queryId, List<ResultColumn> columns) throws IOException {
        this(queryId, columns, null);
    }

    /**
     * @param tenantId the tenant that owns this result, or {@code null} for an anonymous caller
     *                 (stdio mode). Every later lookup by query id is checked against it, so a
     *                 shared listen server cannot serve one client's rows to another.
     */
    public QueryResultStore(String queryId, List<ResultColumn> columns, String tenantId) throws IOException {
        this.queryId = queryId;
        this.tenantId = tenantId;
        this.columns = List.copyOf(columns);
        this.dataFile = Files.createTempFile("open-dbclient-", ".ndjson");
        this.channel = FileChannel.open(
                dataFile, StandardOpenOption.WRITE, StandardOpenOption.READ, StandardOpenOption.DELETE_ON_CLOSE);
        this.createdAtMillis = System.currentTimeMillis();
        this.lastAccessedMillis = createdAtMillis;
        Log.debug("Result store for '%s' created at %s", queryId, dataFile);
    }

    public String queryId() {
        return queryId;
    }

    /** The tenant that owns this result; {@code null} when it was produced with no tenant (stdio). */
    public String tenantId() {
        return tenantId;
    }

    public List<ResultColumn> columns() {
        return columns;
    }

    public long rowCount() {
        return rowCount;
    }

    public long byteCount() {
        return byteCount;
    }

    public Path dataFile() {
        return dataFile;
    }

    public boolean isClosed() {
        return closed;
    }

    /**
     * Marks this store as being read.
     *
     * <p>A pin does not need to be balanced against a close that already happened: pinning is how a
     * reader says "do not delete this under me", so pinning a closed store is a caller bug and is
     * reported rather than ignored.
     *
     * @throws RpcException with {@code QUERY_NOT_FOUND} when the result has already been discarded
     */
    public void pin() {
        synchronized (closeLock) {
            if (closed) {
                throw notAvailable();
            }
            pins++;
        }
    }

    /** Releases a pin, performing the deferred close when this was the last reader. */
    public void unpin() {
        synchronized (closeLock) {
            if (pins <= 0) {
                // Tolerated rather than thrown: an unbalanced unpin is a bug, but turning it into an
                // exception here would mask the original failure in the caller's own error path.
                Log.debug("Result '%s' was unpinned more often than pinned", queryId);
                return;
            }
            pins--;
            if (pins == 0 && closeRequested) {
                closeNow();
            }
        }
    }

    public boolean isPinned() {
        synchronized (closeLock) {
            return pins > 0;
        }
    }

    /** Appends one row, recording a checkpoint when the row index calls for one. */
    public void appendRow(List<Object> values) throws IOException {
        String line = Json.write(encodeRow(values));
        byte[] bytes = line.getBytes(StandardCharsets.UTF_8);

        if (rowCount % CHECKPOINT_INTERVAL == 0) {
            checkpoints.add(new Checkpoint(rowCount, byteCount));
        }

        ByteBuffer buffer = ByteBuffer.wrap(bytes);
        while (buffer.hasRemaining()) {
            channel.write(buffer);
        }
        channel.write(ByteBuffer.wrap(new byte[] {'\n'}));

        byteCount += bytes.length + 1L;
        rowCount++;
    }

    /**
     * Reads a page of rows.
     *
     * @param offset zero-based index of the first row wanted
     * @param limit  maximum number of rows to return
     * @throws RpcException with {@code QUERY_NOT_FOUND} when the store has been closed, which is the
     *                      normal outcome of a page request that raced an eviction
     */
    public Page fetch(int offset, int limit) throws IOException {
        if (closed) {
            throw notAvailable();
        }
        lastAccessedMillis = System.currentTimeMillis();

        int safeOffset = Math.max(0, offset);
        int safeLimit = Math.max(0, limit);
        if (safeLimit == 0 || safeOffset >= rowCount) {
            return new Page(safeOffset, List.of(), rowCount);
        }

        Checkpoint checkpoint = nearestCheckpoint(safeOffset);
        int rowsToSkip = (int) (safeOffset - checkpoint.rowIndex());

        List<String> lines = readLines(checkpoint.byteOffset(), rowsToSkip + safeLimit);

        // The first rowsToSkip lines were read only to advance the position.
        List<List<Object>> rows = new ArrayList<>(Math.min(safeLimit, Math.max(0, lines.size() - rowsToSkip)));
        for (int i = rowsToSkip; i < lines.size(); i++) {
            rows.add(parseRow(lines.get(i)));
        }

        return new Page(safeOffset, rows, rowCount);
    }

    /** Metadata describing this result. */
    public ResultMeta meta() {
        return new ResultMeta(queryId, columns, rowCount, byteCount, createdAtMillis, lastAccessedMillis);
    }

    @Override
    public void close() {
        synchronized (closeLock) {
            if (closed) {
                return;
            }
            if (pins > 0) {
                // Deferred: the reader still needs the file, and the caller that asked for the close
                // (eviction, connection teardown) does not get to pull it away mid-read.
                closeRequested = true;
                return;
            }
            closeNow();
        }
    }

    // ------------------------------------------------------------------
    // internals
    // ------------------------------------------------------------------

    private RpcException notAvailable() {
        return new RpcException(Protocol.ERROR_QUERY_NOT_FOUND,
                "the results of query '" + queryId + "' are no longer available");
    }

    /** Closes the file. Caller holds {@link #closeLock} and has established that no reader is pinned. */
    private void closeNow() {
        closed = true;
        try {
            channel.close();
        } catch (IOException failure) {
            Log.debug("Closing the result file for '%s' failed: %s", queryId, failure.getMessage());
        }
        try {
            Files.deleteIfExists(dataFile);
        } catch (IOException failure) {
            Log.debug("Deleting the result file %s failed: %s", dataFile, failure.getMessage());
        }
    }

    /**
     * Finds the newest checkpoint at or before {@code rowIndex}.
     *
     * Row zero always has a checkpoint, so this never returns null.
     */
    private Checkpoint nearestCheckpoint(int rowIndex) {
        int index = Math.min(checkpoints.size() - 1, rowIndex / CHECKPOINT_INTERVAL);
        return checkpoints.get(Math.max(0, index));
    }

    /**
     * Reads up to {@code maxLines} newline-terminated lines starting at a byte offset.
     *
     * <p>Every read is positioned absolutely. Sharing the channel's mutable position between the
     * paging and export requests that can run at the same time would let one reader continue from the
     * other's offset, which produces rows from the wrong place and no error at all.
     *
     * <p>{@link java.io.RandomAccessFile#readLine()} is not used because it decodes bytes as Latin-1,
     * which turns any UTF-8 content into mojibake - a failure that would only show up for users
     * whose data is not ASCII. Lines are split on raw bytes and decoded afterwards instead.
     */
    private List<String> readLines(long startOffset, int maxLines) throws IOException {
        List<String> lines = new ArrayList<>(Math.min(maxLines, 1024));
        ByteArrayOutputStream pending = new ByteArrayOutputStream(256);
        ByteBuffer buffer = ByteBuffer.allocate(READ_BUFFER_BYTES);
        long position = startOffset;
        boolean exhausted = false;

        while (lines.size() < maxLines && !exhausted) {
            buffer.clear();
            int read = channel.read(buffer, position);
            if (read < 0) {
                exhausted = true;
                break;
            }
            if (read == 0) {
                // A positioned read only returns zero when the file has nothing left at that point.
                break;
            }
            position += read;
            buffer.flip();
            while (buffer.hasRemaining()) {
                byte next = buffer.get();
                if (next == '\n') {
                    lines.add(pending.toString(StandardCharsets.UTF_8));
                    pending.reset();
                    if (lines.size() >= maxLines) {
                        break;
                    }
                } else {
                    pending.write(next);
                }
            }
        }

        // Every appended row ends with a newline, so a trailing fragment means the offset landed
        // mid-file unexpectedly. Reporting it is better than silently dropping a row.
        if (pending.size() > 0) {
            Log.warn("Result file for '%s' ended without a newline; the last row may be incomplete", queryId);
        }
        return lines;
    }

    // ------------------------------------------------------------------
    // row encoding
    // ------------------------------------------------------------------

    /**
     * Converts a row into a JSON-writable form.
     *
     * <p>Only {@code byte[]} needs special handling, because the generic JSON writer would turn it
     * into an array of signed integers and the value would come back as something else entirely. The
     * marker object round-trips exactly and keeps the line human-readable when inspecting a spill file.
     */
    private static Object encodeValue(Object value) {
        if (value instanceof byte[] bytes) {
            return Json.obj(BINARY_KEY, Base64.getEncoder().encodeToString(bytes));
        }
        if (value instanceof List<?> array) {
            List<Object> encoded = new ArrayList<>(array.size());
            for (Object element : array) {
                encoded.add(encodeValue(element));
            }
            return encoded;
        }
        return value;
    }

    private static List<Object> encodeRow(List<Object> values) {
        List<Object> encoded = new ArrayList<>(values.size());
        for (Object value : values) {
            encoded.add(encodeValue(value));
        }
        return encoded;
    }

    /**
     * Reverses {@link #encodeValue(Object)}.
     *
     * <p>Only the exact marker shape is interpreted: an object with the single key {@code $binary} and a
     * string value. A user's own JSON is never a stored cell (cells are scalars or SQL arrays), so this
     * cannot collide with real data.
     */
    private static Object decodeValue(Object value) {
        if (value instanceof Map<?, ?> map) {
            if (map.size() == 1 && map.get(BINARY_KEY) instanceof String encoded) {
                return Base64.getDecoder().decode(encoded);
            }
            return value;
        }
        if (value instanceof List<?> list) {
            List<Object> decoded = new ArrayList<>(list.size());
            for (Object element : list) {
                decoded.add(decodeValue(element));
            }
            return decoded;
        }
        return value;
    }

    @SuppressWarnings("unchecked")
    private static List<Object> parseRow(String line) {
        Object parsed = Json.parse(line);
        if (parsed instanceof List<?> row) {
            List<Object> decoded = new ArrayList<>(row.size());
            for (Object cell : row) {
                decoded.add(decodeValue(cell));
            }
            return decoded;
        }
        throw new IllegalStateException("a stored row is not a JSON array");
    }

    /** A row index paired with the byte offset it starts at. */
    private record Checkpoint(long rowIndex, long byteOffset) {
    }

    /**
     * A page of rows.
     *
     * @param offset   index of the first returned row
     * @param rows     the rows themselves, in stored form
     * @param totalRows total rows in the stored result
     */
    public record Page(int offset, List<List<Object>> rows, long totalRows) {
    }

    /**
     * Everything known about a stored result.
     *
     * @param lastAccessedMillis used for least-recently-used eviction under memory pressure
     */
    public record ResultMeta(
            String queryId,
            List<ResultColumn> columns,
            long rowCount,
            long byteCount,
            long createdAtMillis,
            long lastAccessedMillis) {
    }
}
