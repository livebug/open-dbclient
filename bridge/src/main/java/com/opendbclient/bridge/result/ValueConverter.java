package com.opendbclient.bridge.result;

import java.io.IOException;
import java.io.Reader;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.sql.Array;
import java.sql.Blob;
import java.sql.Clob;
import java.sql.SQLException;
import java.sql.SQLXML;
import java.sql.Struct;
import java.sql.Timestamp;
import java.time.temporal.TemporalAccessor;
import java.util.ArrayList;
import java.util.List;

import com.opendbclient.bridge.log.Log;

/**
 * Converts JDBC values into the two forms the bridge needs: a lossless stored form, and a bounded
 * display form.
 *
 * <p>The two are deliberately separate. One value cannot serve both jobs, and conflating them is how
 * an export silently loses the data it was asked to preserve.
 *
 * <h2>Stored values are lossless</h2>
 *
 * {@link #toStoredValue(Object)} is what goes into a result spill file and out to an export. Nothing
 * is truncated and nothing is described: binary arrives as a {@code byte[]}, a CLOB as its full text,
 * and a long string byte for byte. An export is the operation where the user means "all of it", so a
 * placeholder or a half string there is a wrong answer, not a display convenience. The only bounded
 * cases are a LOB larger than the per-cell ceiling described below, which is reported as an explicit
 * marker rather than silently cut.
 *
 * <h2>Display values are bounded</h2>
 *
 * {@link #toDisplayValue(Object)} projects a stored value onto what the grid shows. A single
 * {@code TEXT} column can hold megabytes, and passing that through untouched would make one row
 * dominate the transfer and could stall the UI on a scroll. Long text is truncated with an explicit
 * marker and binary is described by size, because base64 would triple the payload to display bytes
 * nobody can read. The untouched value remains in the store for export.
 *
 * <h2>Exact numbers travel as strings</h2>
 *
 * JSON numbers become IEEE-754 doubles in JavaScript. A {@code DECIMAL(38,10)} or a {@code BIGINT}
 * beyond 2^53 would come back silently altered - a balance of 9007199254740993 arriving as
 * 9007199254740992 is the kind of bug nobody notices until it matters. Values that cannot be
 * represented exactly are therefore stored as strings. Types that are inherently approximate -
 * {@code FLOAT}, {@code DOUBLE} - stay numeric, because a string would imply a precision they never
 * had.
 */
public final class ValueConverter {

    /** Maximum characters of text carried in one display cell. */
    public static final int MAX_TEXT_LENGTH = 65_536;

    /** Largest integer that a JavaScript number represents exactly (2^53 - 1). */
    private static final BigInteger MAX_EXACT_INTEGER = BigInteger.valueOf(9_007_199_254_740_991L);

    /**
     * Largest binary value that may be read into a stored row.
     *
     * <p>The spill file and the export both scale with the data, but a single cell is held in memory
     * while it is written, so an unbounded BLOB would be a way to exhaust the bridge's heap with one
     * row. The ceiling is high enough for any ordinary document and is reported explicitly when hit.
     */
    public static final long MAX_STORED_BINARY_BYTES = 64L * 1024 * 1024;

    /** Largest number of characters read from a CLOB into a stored row. */
    public static final long MAX_STORED_TEXT_CHARS = 64L * 1024 * 1024;

    private ValueConverter() {
    }

    /**
     * Converts one value from a {@link java.sql.ResultSet} into a lossless stored value.
     *
     * <p>Used for everything that is written down: the result spill file and every export format. No
     * text is truncated here; a value that cannot be represented within the LOB ceiling is replaced
     * by a marker rather than cut.
     *
     * @return a storable value: {@code null}, {@link String}, {@link Boolean}, a {@link Number} that
     *         survives the trip exactly, a {@code byte[]} for binary, or a {@link List} for SQL arrays
     */
    public static Object toStoredValue(Object value) throws SQLException {
        if (value == null) {
            return null;
        }

        // Strings and booleans need no interpretation. No truncation: this is the lossless channel.
        if (value instanceof String text) {
            return text;
        }
        if (value instanceof Boolean flag) {
            return flag;
        }
        if (value instanceof Character character) {
            return character.toString();
        }

        // Integral types: exact when they fit in a double, otherwise textual.
        if (value instanceof Integer || value instanceof Short || value instanceof Byte) {
            return value;
        }
        if (value instanceof Long longValue) {
            // Compare without Math.abs: abs(Long.MIN_VALUE) overflows and stays negative, which would
            // let the most negative long through as a JSON number and lose precision in JavaScript.
            boolean exact = longValue >= -9_007_199_254_740_991L && longValue <= 9_007_199_254_740_991L;
            return exact ? longValue : longValue.toString();
        }
        if (value instanceof BigInteger bigInteger) {
            return bigInteger.abs().compareTo(MAX_EXACT_INTEGER) <= 0 ? bigInteger.longValue() : bigInteger.toString();
        }

        // Fixed-point: always textual, so scale is preserved and precision is never lost.
        if (value instanceof BigDecimal decimal) {
            return decimal.toPlainString();
        }

        // Floating point: genuinely approximate, so a number is the honest representation.
        if (value instanceof Double || value instanceof Float) {
            double number = ((Number) value).doubleValue();
            if (Double.isNaN(number) || Double.isInfinite(number)) {
                // JSON cannot express these. SQL knows them as 'NaN' and 'Infinity', so say so.
                return String.valueOf(number);
            }
            return number;
        }

        // Binary is kept as bytes. Base64/hex decisions belong to the format writers, not here:
        // choosing one now would force it on SQL INSERT, which wants X'...' instead.
        if (value instanceof byte[] bytes) {
            return bytes;
        }

        // Date and time types all have stable, round-trippable textual forms.
        if (value instanceof java.sql.Date || value instanceof java.sql.Time
                || value instanceof Timestamp || value instanceof java.util.Date) {
            return value.toString();
        }
        if (value instanceof TemporalAccessor) {
            return value.toString();
        }

        if (value instanceof Blob blob) {
            return storedBlob(blob);
        }
        if (value instanceof Clob clob) {
            // NClob extends Clob, so it is covered here too.
            return storedClob(clob);
        }
        if (value instanceof SQLXML xml) {
            // SQLXML is the one LOB that has a natural in-memory form: the whole document is text.
            return xml.getString();
        }
        if (value instanceof Array array) {
            return storedArray(array);
        }
        if (value instanceof Struct struct) {
            return storedStruct(struct);
        }

        // Drivers are free to hand back vendor types. Their toString is usually meaningful, and
        // producing *something* beats failing the whole row for one unfamiliar column.
        return String.valueOf(value);
    }

    /**
     * Projects a stored value onto what the grid should show.
     *
     * <p>Binary becomes a size description, long text is cut with a marker, and an SQL array is
     * projected element by element. Everything else is already displayable as it was stored.
     */
    public static Object toDisplayValue(Object stored) {
        if (stored == null) {
            return null;
        }
        if (stored instanceof byte[] bytes) {
            return describeBinary("binary", bytes.length);
        }
        if (stored instanceof String text) {
            return truncate(text);
        }
        if (stored instanceof List<?> array) {
            List<Object> projected = new ArrayList<>(array.size());
            for (Object element : array) {
                projected.add(toDisplayValue(element));
            }
            return projected;
        }
        return stored;
    }

    /**
     * Reads a BLOB into bytes, refusing (and reporting) one beyond the per-cell ceiling.
     *
     * <p>The ceiling is checked before reading so an oversized value is never materialised: the
     * whole point of the limit is that the cell cannot fit comfortably in memory.
     */
    private static Object storedBlob(Blob blob) throws SQLException {
        long length = blob.length();
        if (length > MAX_STORED_BINARY_BYTES) {
            Log.warn(
                    "A binary value of %d bytes exceeds the %d byte per-cell limit and was replaced by a marker",
                    length, MAX_STORED_BINARY_BYTES);
            return binaryLimitMarker("blob", length);
        }
        return blob.getBytes(1, (int) length);
    }

    /**
     * Reads a CLOB to its full text, stopping at the per-cell character ceiling.
     *
     * <p>Streamed rather than fetched with {@code getSubString}: the length may be unknown or lie, and
     * a stream is what the driver already has without materialising a second copy.
     */
    private static String storedClob(Clob clob) throws SQLException {
        StringBuilder text = new StringBuilder(1024);
        try (Reader reader = clob.getCharacterStream()) {
            char[] buffer = new char[8192];
            int read;
            while ((read = reader.read(buffer)) >= 0) {
                text.append(buffer, 0, read);
                if (text.length() > MAX_STORED_TEXT_CHARS) {
                    long length = safeLength(clob::length);
                    Log.warn(
                            "A text value of %s characters exceeds the %d character per-cell limit and was replaced by a marker",
                            length < 0 ? "more than " + MAX_STORED_TEXT_CHARS : String.valueOf(length),
                            MAX_STORED_TEXT_CHARS);
                    return textLimitMarker("clob", length);
                }
            }
        } catch (IOException failure) {
            // Wrapped rather than swallowed: RowReader degrades one cell and says why.
            throw new SQLException("could not read a CLOB value: " + failure.getMessage(), failure);
        }
        return text.toString();
    }

    private static List<Object> storedArray(Array array) throws SQLException {
        Object raw = array.getArray();
        List<Object> result = new ArrayList<>();
        if (raw instanceof Object[] elements) {
            for (Object element : elements) {
                result.add(toStoredValue(element));
            }
            return result;
        }
        // Some drivers return a ResultSet instead of an array for getArray().
        result.add(String.valueOf(raw));
        return result;
    }

    private static String storedStruct(Struct struct) {
        // Read the type name up front. Calling it from inside the catch block below would risk
        // throwing from the exception handler itself, replacing a recoverable problem with a
        // failure of the whole row.
        String typeName = "STRUCT";
        try {
            typeName = struct.getSQLTypeName();
        } catch (SQLException failure) {
            Log.debug("Could not read a STRUCT type name: %s", failure.getMessage());
        }

        try {
            Object[] attributes = struct.getAttributes();
            StringBuilder text = new StringBuilder(typeName).append('(');
            for (int i = 0; i < attributes.length; i++) {
                if (i > 0) {
                    text.append(", ");
                }
                // Attributes are converted like any other value so a binary or long attribute keeps
                // its stored form; the display projection still bounds the result.
                text.append(String.valueOf(toStoredValue(attributes[i])));
            }
            return text.append(')').toString();
        } catch (SQLException failure) {
            Log.debug("Could not read STRUCT attributes: %s", failure.getMessage());
            return typeName;
        }
    }

    private static String describeBinary(String kind, long length) {
        return length < 0
                ? "[" + kind + "]"
                : "[" + kind + " " + length + " byte" + (length == 1 ? "" : "s") + ", use Export to save it]";
    }

    /**
     * An explicit marker for a value too large to carry.
     *
     * <p>Deliberately unmistakable in the output file: a user seeing this in an export must be able to
     * tell it apart from their own data, and a downstream tool must not mistake it for a real value.
     */
    private static String binaryLimitMarker(String kind, long length) {
        return "[" + kind + " too large: " + length + " bytes exceeds the " + MAX_STORED_BINARY_BYTES
                + " byte per-cell limit, value omitted]";
    }

    private static String textLimitMarker(String kind, long length) {
        String size = length < 0 ? "more than " + MAX_STORED_TEXT_CHARS : String.valueOf(length);
        return "[" + kind + " too large: " + size + " characters exceeds the " + MAX_STORED_TEXT_CHARS
                + " character per-cell limit, value omitted]";
    }

    private static long safeLength(LengthSupplier supplier) {
        try {
            return supplier.length();
        } catch (SQLException failure) {
            return -1;
        }
    }

    private static String truncate(String text) {
        if (text.length() <= MAX_TEXT_LENGTH) {
            return text;
        }
        return text.substring(0, MAX_TEXT_LENGTH) + truncationMarker(text.length() - MAX_TEXT_LENGTH);
    }

    private static String truncationMarker(long omitted) {
        return "... [" + omitted + " more character" + (omitted == 1 ? "" : "s") + " omitted]";
    }

    /** A value whose length is fetched lazily and may fail. */
    @FunctionalInterface
    private interface LengthSupplier {
        long length() throws SQLException;
    }
}
