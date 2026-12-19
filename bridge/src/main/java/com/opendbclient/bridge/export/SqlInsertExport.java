package com.opendbclient.bridge.export;

import java.io.BufferedWriter;
import java.io.IOException;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.regex.Pattern;

import com.opendbclient.bridge.result.ResultColumn;

/**
 * Writes portable {@code INSERT} statements.
 *
 * <p>Intended for moving data into another database, so the output has to be valid on databases the
 * tool has never seen. Everything emitted is standard SQL: no vendor-specific quoting, no
 * {@code UPSERT} syntax, no batch separators.
 *
 * <h2>Identifiers</h2>
 *
 * <p>Table and column names are quoted with the character the driver reported when the caller supplies
 * one ({@code "} for PostgreSQL, a backtick for MySQL, and so on), with an embedded quote doubled the
 * way every SQL dialect expects. Without that, a column called {@code order} or a name containing a
 * space produces a script that fails on its first row. A table name may be qualified
 * ({@code schema.table}): each dot-separated part is quoted separately, and nothing beyond splitting
 * on the dot is attempted - a name that itself contains a dot has to be handled by the caller, since
 * by the time it arrives the separator and the name are indistinguishable. When no quote is supplied -
 * the database cannot quote identifiers, or the caller pre-quoted the names - the names are written
 * verbatim, which is the historical behaviour.
 *
 * <h2>Literals</h2>
 *
 * <p>The interesting problem is literals. Values arrive either as real numbers, or as strings that
 * were deliberately kept textual to preserve precision - a {@code BIGINT} beyond 2^53, or a
 * {@code DECIMAL} whose scale matters. Quoting those would silently turn a number into text in the
 * destination database, so a string is emitted bare when its column is numeric and the text is
 * genuinely numeric. Anything else is quoted, which also covers error markers and any other text
 * that ended up in a numeric column.
 *
 * <p>Binary is the one value with a native SQL form: it is written as {@code X'<hex>'} rather than
 * Base64. This is the deliberate exception to the export-wide convention that binary in a text format
 * is Base64 - an INSERT script is meant to be executed, and every mainstream database accepts a hex
 * binary literal while none accepts a Base64 string for a binary column.
 */
public final class SqlInsertExport implements ExportTarget {

    /** Matches a decimal literal that a database will accept unquoted. */
    private static final Pattern NUMERIC_LITERAL = Pattern.compile("[-+]?\\d+(\\.\\d+)?([eE][-+]?\\d+)?");
    private static final char[] HEX_DIGITS = "0123456789abcdef".toCharArray();

    private final Path target;
    private final String tableName;
    private final String referenceTable;
    private final int rowsPerStatement;
    private final String statementTerminator;
    private final String quote;
    private final boolean backslashEscapes;

    private Writer writer;
    private List<ResultColumn> columns;
    private String columnList;
    private int rowsInBatch;

    /**
     * @param quote identifier quote character reported by the driver, or {@code null}/empty when the
     *              names must be written verbatim
     */
    public SqlInsertExport(
            Path target,
            String tableName,
            int rowsPerStatement,
            String statementTerminator,
            String quote) {
        this(target, tableName, rowsPerStatement, statementTerminator, quote, false);
    }

    /**
     * @param backslashEscapes whether backslashes inside string literals must be doubled, as MySQL
     *                         and MariaDB do by default. Pass false for standard SQL, where a
     *                         backslash is an ordinary character. Callers exporting a result from a
     *                         MySQL-family connection should set this; the option overrides it.
     */
    public SqlInsertExport(
            Path target,
            String tableName,
            int rowsPerStatement,
            String statementTerminator,
            String quote,
            boolean backslashEscapes) {
        this.target = target;
        this.tableName = tableName;
        this.quote = quote == null ? "" : quote;
        this.referenceTable = qualifiedName(tableName, this.quote);
        this.rowsPerStatement = Math.max(1, rowsPerStatement);
        this.statementTerminator = statementTerminator == null || statementTerminator.isEmpty()
                ? ";"
                : statementTerminator;
        this.backslashEscapes = backslashEscapes;
    }

    @Override
    public void begin(List<ResultColumn> sourceColumns) throws IOException {
        this.columns = List.copyOf(sourceColumns);
        this.writer = new BufferedWriter(
                new OutputStreamWriter(Files.newOutputStream(target), StandardCharsets.UTF_8), 64 * 1024);

        StringBuilder names = new StringBuilder();
        for (int i = 0; i < columns.size(); i++) {
            if (i > 0) {
                names.append(", ");
            }
            names.append(identifier(quote, columnName(columns.get(i))));
        }
        this.columnList = names.toString();

        writer.write("-- Generated by Open DB Client\n");
        writer.write("-- " + columns.size() + " column(s), table " + tableName + "\n\n");
    }

    @Override
    public void row(List<Object> values) throws IOException {
        // Stream each row straight into the writer instead of accumulating a whole batch: one wide
        // CLOB row times rowsPerStatement could otherwise hold hundreds of megabytes in memory.
        if (rowsInBatch == 0) {
            writer.write("INSERT INTO ");
            writer.write(referenceTable);
            writer.write(" (");
            writer.write(columnList);
            writer.write(") VALUES\n");
        } else {
            writer.write(",\n");
        }

        writer.write('(');
        for (int i = 0; i < values.size(); i++) {
            if (i > 0) {
                writer.write(", ");
            }
            ResultColumn column = i < columns.size() ? columns.get(i) : null;
            writer.write(literal(values.get(i), column));
        }
        writer.write(')');

        rowsInBatch++;
        if (rowsInBatch >= rowsPerStatement) {
            flushBatch();
        }
    }

    @Override
    public void end() throws IOException {
        flushBatch();
        if (writer != null) {
            writer.flush();
        }
    }

    @Override
    public void close() throws IOException {
        if (writer != null) {
            flushBatch();
            writer.close();
            writer = null;
        }
    }

    private void flushBatch() throws IOException {
        if (rowsInBatch == 0 || writer == null) {
            return;
        }
        writer.write(statementTerminator);
        writer.write('\n');
        rowsInBatch = 0;
    }

    /**
     * Renders one value as a SQL literal.
     *
     * @param column the column the value came from, used to decide whether a numeric-looking string
     *               should stay unquoted
     */
    private String literal(Object value, ResultColumn column) {
        if (value == null) {
            return "NULL";
        }
        if (value instanceof Boolean flag) {
            // Spelled out rather than 1/0: PostgreSQL rejects integers for a boolean column.
            return flag ? "TRUE" : "FALSE";
        }
        if (value instanceof byte[] bytes) {
            return binaryLiteral(bytes);
        }
        if (value instanceof Number number) {
            return number.toString();
        }
        if (value instanceof List<?> array) {
            // A SQL array literal is vendor-specific, so the JSON form is emitted as text. Guessing
            // at ARRAY[...] syntax would produce a statement that fails on most databases.
            return quote(String.valueOf(array));
        }

        String text = String.valueOf(value);
        if (column != null && isNumericType(column.jdbcType()) && NUMERIC_LITERAL.matcher(text).matches()) {
            return text;
        }
        return quote(text);
    }

    /** Writes a binary value as the standard hex literal {@code X'0a1b'}. */
    private static String binaryLiteral(byte[] bytes) {
        StringBuilder literal = new StringBuilder(bytes.length * 2 + 3);
        literal.append("X'");
        for (byte value : bytes) {
            literal.append(HEX_DIGITS[(value >> 4) & 0xF]).append(HEX_DIGITS[value & 0xF]);
        }
        return literal.append('\'').toString();
    }

    /**
     * Quotes a string literal. Doubling embedded single quotes works on every SQL dialect; doubling
     * backslashes as well is only correct where the database treats backslash as an escape
     * character (MySQL/MariaDB by default), so it is controlled by the {@code backslashEscapes}
     * option rather than applied unconditionally.
     */
    private String quote(String text) {
        String escaped = backslashEscapes ? text.replace("\\", "\\\\") : text;
        return "'" + escaped.replace("'", "''") + "'";
    }

    /**
     * Quotes one identifier with the database's own quote character.
     *
     * <p>Embedded quote characters are doubled, which is the standard SQL escape rule. An empty quote
     * means the database cannot quote identifiers; the name is then returned untouched.
     */
    private static String identifier(String quote, String name) {
        if (quote == null || quote.isEmpty() || name == null) {
            return name;
        }
        return quote + name.replace(quote, quote + quote) + quote;
    }

    /**
     * Quotes a possibly qualified name one dot-separated part at a time.
     *
     * <p>Only the simple {@code schema.table} shape is handled. The alternative - trying to decide
     * whether a dot is a separator or part of a quoted name - requires parsing SQL in a place that
     * only ever received a name string, and guessing wrong mangles a valid identifier.
     *
     * <p>A part that already begins and ends with the quote character is left exactly as it is. A
     * caller may legitimately pre-quote a name (the extension does, so that the same name also works
     * in the {@code SELECT} it runs), and quoting it again would produce {@code """orders"""} - a
     * script that targets a table whose name contains quote characters. Detection is a prefix and
     * suffix test, not a parse: an embedded separator inside a quoted part is out of scope, as
     * documented above.
     */
    private static String qualifiedName(String name, String quote) {
        if (name == null || quote == null || quote.isEmpty()) {
            return name;
        }
        String[] parts = name.split("\\.");
        StringBuilder quoted = new StringBuilder(name.length() + parts.length * 2);
        for (int i = 0; i < parts.length; i++) {
            if (i > 0) {
                quoted.append('.');
            }
            String part = parts[i];
            quoted.append(isAlreadyQuoted(part, quote) ? part : identifier(quote, part));
        }
        return quoted.toString();
    }

    private static boolean isAlreadyQuoted(String name, String quote) {
        return name.length() >= quote.length() * 2 && name.startsWith(quote) && name.endsWith(quote);
    }

    /**
     * The name to put in the INSERT column list.
     *
     * <p>The label is preferred because it is what the result set calls the column, but a computed
     * expression on some drivers has no label and the physical name is then the only usable spelling.
     */
    private static String columnName(ResultColumn column) {
        return column.label() == null || column.label().isBlank() ? column.name() : column.label();
    }

    private static boolean isNumericType(int jdbcType) {
        return switch (jdbcType) {
            case java.sql.Types.TINYINT, java.sql.Types.SMALLINT, java.sql.Types.INTEGER,
                 java.sql.Types.BIGINT, java.sql.Types.DECIMAL, java.sql.Types.NUMERIC,
                 java.sql.Types.FLOAT, java.sql.Types.REAL, java.sql.Types.DOUBLE -> true;
            default -> false;
        };
    }
}
