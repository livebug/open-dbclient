package com.opendbclient.bridge.result;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.sql.Array;
import java.sql.Blob;
import java.sql.Clob;
import java.sql.SQLException;
import java.util.Arrays;
import java.util.List;

import javax.sql.rowset.serial.SerialClob;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.TestRunner;

/**
 * Tests for the two value channels.
 *
 * <p>The property that matters is the split: storage and export must be lossless, display must be
 * bounded. A test of only the display side would pass while every export was silently truncated, so
 * each case checks both forms of the same value.
 */
public final class ValueConverterTests {

    private ValueConverterTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("stored text is not truncated, displayed text is", ValueConverterTests::longTextSplit);
        runner.test("a byte array is stored as bytes and displayed as a size", ValueConverterTests::binarySplit);
        runner.test("a Blob is read into its bytes", ValueConverterTests::blobIsRead);
        runner.test("a Clob is read into its full text", ValueConverterTests::clobIsRead);
        runner.test("a CLOB beyond the display limit is only cut for display", ValueConverterTests::clobDisplayIsCut);
        runner.test("exact numbers travel as strings", ValueConverterTests::exactNumbers);
        runner.test("Long.MIN_VALUE is text, not a sign-overflowed number", ValueConverterTests::mostNegativeLongIsText);
        runner.test("NaN is stored as a recognisable string", ValueConverterTests::nanIsText);
        runner.test("an SQL array is projected element by element", ValueConverterTests::arrayProjection);
    }

    // ------------------------------------------------------------------
    // tests
    // ------------------------------------------------------------------

    private static void longTextSplit() throws SQLException {
        String text = "a".repeat(ValueConverter.MAX_TEXT_LENGTH + 4_464);

        Object stored = ValueConverter.toStoredValue(text);
        Assert.equal(text, stored, "the stored value is the whole string");

        Object displayed = ValueConverter.toDisplayValue(stored);
        Assert.that(displayed instanceof String, "a displayed long text is a string");
        String shown = (String) displayed;
        Assert.equal(ValueConverter.MAX_TEXT_LENGTH + "... [4464 more characters omitted]".length(),
                shown.length(), "the displayed value is capped plus the marker");
        Assert.that(shown.startsWith("a".repeat(ValueConverter.MAX_TEXT_LENGTH)), "the prefix is intact");
        Assert.that(shown.endsWith("... [4464 more characters omitted]"), "the marker counts the omission");
    }

    private static void binarySplit() throws SQLException {
        byte[] bytes = {0, 1, -1, 127, -128};

        Object stored = ValueConverter.toStoredValue(bytes);
        Assert.that(stored instanceof byte[], "the stored value stays binary");
        Assert.that(Arrays.equals(bytes, (byte[]) stored), "the stored bytes are unchanged");

        Assert.equal("[binary 5 bytes, use Export to save it]",
                ValueConverter.toDisplayValue(stored), "the grid shows a size description");
        Assert.equal("[binary 1 byte, use Export to save it]",
                ValueConverter.toDisplayValue(new byte[] {42}), "singular byte");
    }

    private static void blobIsRead() throws SQLException {
        byte[] content = {(byte) 0xDE, (byte) 0xAD, (byte) 0xBE, (byte) 0xEF};

        Object stored = ValueConverter.toStoredValue(new FakeBlob(content));
        Assert.that(stored instanceof byte[], "a Blob becomes its bytes");
        Assert.that(Arrays.equals(content, (byte[]) stored), "the Blob's bytes are unchanged");
        Assert.equal("[binary 4 bytes, use Export to save it]",
                ValueConverter.toDisplayValue(stored), "and the grid describes them");
    }

    private static void clobIsRead() throws SQLException {
        // Longer than the display cap, so a shared truncation on the storage path would show up here.
        String text = "文".repeat(ValueConverter.MAX_TEXT_LENGTH + 10);

        Object stored = ValueConverter.toStoredValue(new SerialClob(text.toCharArray()));
        Assert.equal(text, stored, "the stored CLOB is the whole text");
    }

    private static void clobDisplayIsCut() throws SQLException {
        String text = "x".repeat(ValueConverter.MAX_TEXT_LENGTH + 2);

        Object stored = ValueConverter.toStoredValue(new SerialClob(text.toCharArray()));
        String shown = (String) ValueConverter.toDisplayValue(stored);
        Assert.that(shown.endsWith("... [2 more characters omitted]"), "the display marker is added");
        Assert.equal(text, stored, "the stored text is still whole");
    }

    private static void exactNumbers() throws SQLException {
        // 2^53 + 1 cannot be a JavaScript number without changing value.
        long beyondExact = 9_007_199_254_740_993L;
        Assert.equal("9007199254740993", ValueConverter.toStoredValue(beyondExact), "a long beyond 2^53");
        Assert.equal(42L, ValueConverter.toStoredValue(42L), "a long inside 2^53 stays numeric");

        Assert.equal("123.4500", ValueConverter.toStoredValue(new BigDecimal("123.4500")),
                "a decimal keeps its scale");
        Assert.equal(new BigInteger("9007199254740993").toString(),
                ValueConverter.toStoredValue(new BigInteger("9007199254740993")),
                "a large integer becomes text");
        Assert.equal(17L, ValueConverter.toStoredValue(BigInteger.valueOf(17)), "a small BigInteger stays numeric");
    }

    private static void mostNegativeLongIsText() throws SQLException {
        // abs(Long.MIN_VALUE) overflows back to Long.MIN_VALUE; a sign-based check must still treat it
        // as outside the exact JSON range and keep it as text.
        Assert.equal("-9223372036854775808", Long.toString(Long.MIN_VALUE), "the fixture is Long.MIN_VALUE");
        Assert.equal(Long.toString(Long.MIN_VALUE), ValueConverter.toStoredValue(Long.MIN_VALUE),
                "Long.MIN_VALUE cannot be a JavaScript number");
        Assert.equal(Long.toString(Long.MAX_VALUE), ValueConverter.toStoredValue(Long.MAX_VALUE),
                "Long.MAX_VALUE cannot be a JavaScript number either");
        Assert.equal(42L, ValueConverter.toStoredValue(42L), "an ordinary long stays numeric");
    }

    private static void nanIsText() throws SQLException {
        Assert.equal("NaN", ValueConverter.toStoredValue(Double.NaN), "NaN cannot be a JSON number");
        Assert.equal("Infinity", ValueConverter.toStoredValue(Double.POSITIVE_INFINITY), "positive infinity");
        Assert.equal(1.5, ValueConverter.toStoredValue(1.5d), "a finite double stays numeric");
    }

    private static void arrayProjection() throws SQLException {
        String longText = "z".repeat(ValueConverter.MAX_TEXT_LENGTH + 5);
        Object stored = ValueConverter.toStoredValue(
                new FakeArray(new Object[] {new byte[] {1, 2}, longText, 7L}));

        Assert.that(stored instanceof List<?>, "an SQL array is stored as a list");
        List<?> storedList = (List<?>) stored;
        Assert.equal(3, storedList.size(), "three elements");
        Assert.that(storedList.get(0) instanceof byte[], "a binary element stays binary");
        Assert.equal(longText, storedList.get(1), "a long element is not truncated when stored");

        List<?> displayed = (List<?>) ValueConverter.toDisplayValue(stored);
        Assert.equal("[binary 2 bytes, use Export to save it]", displayed.get(0), "binary is described");
        Assert.that(((String) displayed.get(1)).endsWith("more characters omitted]"), "long text is cut");
        Assert.equal(7L, displayed.get(2), "a scalar is untouched");
    }

    // ------------------------------------------------------------------
    // fakes
    // ------------------------------------------------------------------

    /** Minimal Blob backed by a byte array; the real one needs a database. */
    private static final class FakeBlob implements Blob {

        private final byte[] content;

        FakeBlob(byte[] content) {
            this.content = content;
        }

        @Override
        public long length() {
            return content.length;
        }

        @Override
        public byte[] getBytes(long pos, int length) {
            int start = Math.max(0, (int) pos - 1);
            return Arrays.copyOfRange(content, start, Math.min(content.length, start + length));
        }

        @Override
        public InputStream getBinaryStream() {
            return new ByteArrayInputStream(content);
        }

        @Override
        public long position(byte[] pattern, long start) {
            throw new UnsupportedOperationException();
        }

        @Override
        public long position(Blob pattern, long start) {
            throw new UnsupportedOperationException();
        }

        @Override
        public int setBytes(long pos, byte[] bytes) {
            throw new UnsupportedOperationException();
        }

        @Override
        public int setBytes(long pos, byte[] bytes, int offset, int len) {
            throw new UnsupportedOperationException();
        }

        @Override
        public OutputStream setBinaryStream(long pos) {
            throw new UnsupportedOperationException();
        }

        @Override
        public void truncate(long len) {
            throw new UnsupportedOperationException();
        }

        @Override
        public void free() {
        }

        @Override
        public InputStream getBinaryStream(long pos, long length) {
            int start = Math.max(0, (int) pos - 1);
            return new ByteArrayInputStream(content, start, Math.min(content.length - start, (int) length));
        }
    }

    /** Minimal SQL Array backed by an object array; the real one needs a database. */
    private static final class FakeArray implements Array {

        private final Object[] elements;

        FakeArray(Object[] elements) {
            this.elements = elements;
        }

        @Override
        public String getBaseTypeName() {
            return "ARRAY";
        }

        @Override
        public int getBaseType() {
            return java.sql.Types.OTHER;
        }

        @Override
        public Object getArray() {
            return elements;
        }

        @Override
        public Object getArray(java.util.Map<String, Class<?>> map) {
            return elements;
        }

        @Override
        public Object getArray(long index, int count) {
            return Arrays.copyOfRange(elements, (int) index - 1, (int) index - 1 + count);
        }

        @Override
        public Object getArray(long index, int count, java.util.Map<String, Class<?>> map) {
            return getArray(index, count);
        }

        @Override
        public java.sql.ResultSet getResultSet() {
            throw new UnsupportedOperationException();
        }

        @Override
        public java.sql.ResultSet getResultSet(java.util.Map<String, Class<?>> map) {
            throw new UnsupportedOperationException();
        }

        @Override
        public java.sql.ResultSet getResultSet(long index, int count) {
            throw new UnsupportedOperationException();
        }

        @Override
        public java.sql.ResultSet getResultSet(long index, int count, java.util.Map<String, Class<?>> map) {
            throw new UnsupportedOperationException();
        }

        @Override
        public void free() {
        }
    }

    /** Kept so an accidental unused import of Clob would be a compile error rather than a warning. */
    @SuppressWarnings("unused")
    private static Clob unusedClobReference() {
        return null;
    }
}
