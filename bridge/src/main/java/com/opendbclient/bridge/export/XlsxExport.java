package com.opendbclient.bridge.export;

import java.io.BufferedOutputStream;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.sql.Types;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import com.opendbclient.bridge.log.Log;
import com.opendbclient.bridge.result.ResultColumn;
import com.opendbclient.bridge.rpc.RpcException;

/**
 * Writes a minimal {@code .xlsx} workbook.
 *
 * <h2>Why this is hand-written</h2>
 *
 * Apache POI is the obvious choice and would add roughly ten megabytes to an artifact whose entire
 * purpose is to stay small and dependency-free - the bridge is a bare {@code java -jar} program for a
 * reason, namely that it has to coexist with whatever fat driver jar a user supplies. An {@code xlsx}
 * is a ZIP of XML parts, and the subset needed to emit a worksheet of values is small enough to write
 * directly and to keep streaming.
 *
 * <h2>Streaming with more than one sheet</h2>
 *
 * A ZIP's entries are written in sequence and its table of contents is built as it goes, but Excel
 * requires {@code [Content_Types].xml} to declare every worksheet - and that file is written first.
 * The sheet count is only known once the data has been read, which is the whole difficulty. Rather
 * than give up and impose a single-sheet limit, each sheet is streamed to a temporary file and the
 * archive is assembled afterwards. Memory stays bounded by the write buffers; only disk grows, and
 * only by the size of the output the user asked for.
 *
 * <h2>Hard limits are enforced, not exceeded</h2>
 *
 * Excel refuses to open a workbook that breaks its own limits - 32,767 characters per cell and 16,384
 * columns per worksheet - and shows a repair dialog instead of the data. Both are checked here: long
 * cells are cut with an explicit marker, and a result wider than the column limit is rejected with a
 * clear error rather than written to a file that cannot be opened. Binary cells become Base64 text,
 * which is the only form a text cell can carry without corruption.
 *
 * <h2>Strings are inline</h2>
 *
 * The usual shared-string table would deduplicate repeated values, but it needs the whole column in
 * memory to build, which is exactly what this design avoids. Inline strings trade some file size for
 * the guarantee that memory use is independent of row count.
 */
public final class XlsxExport implements ExportTarget {

    /** Excel refuses to open a worksheet with more rows than this. */
    private static final int EXCEL_MAX_ROWS = 1_048_576;

    /** Excel refuses to open a worksheet with more columns than this. */
    static final int EXCEL_MAX_COLUMNS = 16_384;

    /** Excel's hard limit on the characters in one cell. */
    static final int EXCEL_MAX_CELL_TEXT = 32_767;

    /** A numeric literal that Excel can read as a number, matching SqlInsertExport's rule. */
    private static final Pattern NUMERIC_LITERAL = Pattern.compile("[-+]?\\d+(\\.\\d+)?([eE][-+]?\\d+)?");

    /** Excel's date epoch (the 1900 date system compensates for the non-existent 1900-02-29). */
    private static final LocalDate EXCEL_EPOCH = LocalDate.of(1899, 12, 30);

    /** Placed after a truncated cell value; the count makes the loss visible in the file itself. */
    private static final String CELL_TRUNCATION_PREFIX = "… [";
    private static final String CELL_TRUNCATION_SUFFIX = " more characters omitted]";

    private static final String WORKSHEET_NAMESPACE =
            "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    private static final String RELATIONSHIPS_NAMESPACE =
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    private static final String PACKAGE_RELATIONSHIPS_NAMESPACE =
            "http://schemas.openxmlformats.org/package/2006/relationships";

    private final Path target;
    private final int maxRowsPerSheet;
    private final boolean includeHeader;
    private final boolean useColumnRemarks;

    private final List<Path> sheetFiles = new ArrayList<>();

    private Path currentSheetFile;
    private Writer sheetWriter;
    private int rowsInSheet;
    private int sheetNumber;
    private List<ResultColumn> columns = List.of();

    public XlsxExport(Path target, int maxRowsPerSheet, boolean includeHeader, boolean useColumnRemarks) {
        this.target = target;
        // Clamped rather than trusted: a larger value would produce a workbook Excel cannot open.
        this.maxRowsPerSheet = Math.min(EXCEL_MAX_ROWS, Math.max(1, maxRowsPerSheet));
        this.includeHeader = includeHeader;
        this.useColumnRemarks = useColumnRemarks;
    }

    @Override
    public void begin(List<ResultColumn> columns) throws IOException {
        this.columns = List.copyOf(columns);
        startSheet(columns, true);
    }

    @Override
    public void row(List<Object> values) throws IOException {
        if (rowsInSheet >= maxRowsPerSheet) {
            // Roll over: finish the current worksheet and begin another.
            startSheet(null, false);
        }
        writeRow(values, true);
    }

    @Override
    public void end() throws IOException {
        closeCurrentSheet();
        assembleWorkbook();
    }

    @Override
    public void close() throws IOException {
        closeCurrentSheet();
        for (Path sheet : sheetFiles) {
            try {
                Files.deleteIfExists(sheet);
            } catch (IOException failure) {
                Log.debug("Could not delete the temporary worksheet %s: %s", sheet, failure.getMessage());
            }
        }
        sheetFiles.clear();
    }

    // ------------------------------------------------------------------
    // worksheet streaming
    // ------------------------------------------------------------------

    private void startSheet(List<ResultColumn> columns, boolean isFirst) throws IOException {
        closeCurrentSheet();

        sheetNumber++;
        currentSheetFile = Files.createTempFile("open-dbclient-sheet-", ".xml");
        sheetFiles.add(currentSheetFile);

        sheetWriter = new BufferedWriter(
                new OutputStreamWriter(Files.newOutputStream(currentSheetFile), StandardCharsets.UTF_8), 64 * 1024);
        sheetWriter.write("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>");
        sheetWriter.write("<worksheet xmlns=\"" + WORKSHEET_NAMESPACE + "\"><sheetData>");

        rowsInSheet = 0;
        if (isFirst && includeHeader && columns != null) {
            List<Object> header = new ArrayList<>(columns.size());
            for (ResultColumn column : columns) {
                header.add(ExportTarget.headerLabel(column, useColumnRemarks));
            }
            writeRow(header, false);
        }
    }

    private void closeCurrentSheet() throws IOException {
        if (sheetWriter == null) {
            return;
        }
        sheetWriter.write("</sheetData></worksheet>");
        sheetWriter.close();
        sheetWriter = null;
        currentSheetFile = null;
    }

    private void writeRow(List<Object> values, boolean applyColumnTypes) throws IOException {
        if (values.size() > EXCEL_MAX_COLUMNS) {
            // The whole workbook would be unopenable, and the user's only clue would be Excel's
            // "we found a problem with some content" dialog. Refusing says which limit was hit.
            throw RpcException.invalidParams("the result has " + values.size() + " columns; "
                    + "an .xlsx worksheet holds at most " + EXCEL_MAX_COLUMNS
                    + ". Export fewer columns, or use CSV or JSON.");
        }

        rowsInSheet++;
        sheetWriter.write("<row r=\"" + rowsInSheet + "\">");

        for (int i = 0; i < values.size(); i++) {
            Object value = values.get(i);
            if (value == null) {
                // An omitted cell is treated as empty, and skipping it keeps the file smaller than
                // emitting an explicit placeholder for every gap.
                continue;
            }

            String reference = columnLetter(i + 1) + rowsInSheet;
            if (value instanceof Boolean flag) {
                sheetWriter.write("<c r=\"" + reference + "\" t=\"b\"><v>" + (flag ? "1" : "0") + "</v></c>");
            } else if (value instanceof Number number) {
                sheetWriter.write("<c r=\"" + reference + "\"><v>" + number + "</v></c>");
            } else if (applyColumnTypes && value instanceof String text
                    && writeTypedCell(reference, text, i)) {
                // The typed cell (numeric or date) has been written by writeTypedCell.
            } else {
                // renderText turns binary into Base64; truncation happens before XML escaping, because
                // Excel's limit applies to the decoded cell text rather than the entity-escaped form.
                String rendered = truncateCellText(ExportTarget.renderText(value));
                sheetWriter.write("<c r=\"" + reference + "\" t=\"inlineStr\"><is><t xml:space=\"preserve\">"
                        + escapeXml(rendered) + "</t></is></c>");
            }
        }

        sheetWriter.write("</row>");
    }

    /**
     * Writes a value that the column's SQL type lets Excel treat as a number or a date.
     *
     * <p>Values arrive here as text because {@link com.opendbclient.bridge.result.ValueConverter}
     * keeps decimals and temporal values textual for lossless transport. The column's JDBC type is
     * the only signal that a string such as {@code 123.45} or {@code 2024-01-02} is a number or a
     * date rather than a label, so that is what decides the cell type. Excel stores numbers as
     * IEEE-754 doubles, so a decimal with more than about 15 significant digits may be displayed
     * with less precision; the file is for viewing and summing, not for exact round-tripping.
     *
     * @return whether a typed cell was written; false leaves the value to the text path
     */
    private boolean writeTypedCell(String reference, String text, int index) throws IOException {
        if (index >= columns.size()) {
            return false;
        }
        ResultColumn column = columns.get(index);
        int jdbcType = column.jdbcType();
        if (isNumericType(jdbcType) && NUMERIC_LITERAL.matcher(text).matches()) {
            sheetWriter.write("<c r=\"" + reference + "\"><v>" + text + "</v></c>");
            return true;
        }
        Double serial = excelSerial(text, jdbcType);
        if (serial == null) {
            return false;
        }
        sheetWriter.write("<c r=\"" + reference + "\" s=\"" + dateStyle(jdbcType) + "\"><v>"
                + formatSerial(serial) + "</v></c>");
        return true;
    }

    private static Double excelSerial(String text, int jdbcType) {
        String value = text.trim();
        try {
            return switch (jdbcType) {
                case Types.DATE -> serial(LocalDate.parse(value));
                case Types.TIME, Types.TIME_WITH_TIMEZONE -> fraction(LocalTime.parse(value));
                case Types.TIMESTAMP, Types.TIMESTAMP_WITH_TIMEZONE -> {
                    LocalDateTime dateTime = parseDateTime(value);
                    yield dateTime == null ? null
                            : serial(dateTime.toLocalDate()) + fraction(dateTime.toLocalTime());
                }
                default -> null;
            };
        } catch (DateTimeParseException failure) {
            // Not in the format this driver uses; keep the original text rather than guessing.
            return null;
        }
    }

    private static LocalDateTime parseDateTime(String value) {
        String normalized = value.replace(' ', 'T');
        try {
            return LocalDateTime.parse(normalized);
        } catch (DateTimeParseException ignored) {
            // Try an offset form such as 2024-01-02T03:04:05+08:00 next.
        }
        try {
            return OffsetDateTime.parse(normalized).toLocalDateTime();
        } catch (DateTimeParseException ignored) {
            return null;
        }
    }

    private static double serial(LocalDate date) {
        return ChronoUnit.DAYS.between(EXCEL_EPOCH, date);
    }

    /** Time of day as a fraction of a day, the form Excel expects in a time/date serial. */
    private static double fraction(LocalTime time) {
        return time.toSecondOfDay() / 86_400.0 + time.getNano() / 86_400_000_000_000.0;
    }

    private static String formatSerial(double value) {
        if (value == Math.rint(value) && Math.abs(value) < 1e15) {
            return Long.toString((long) value);
        }
        // Plain notation avoids the E-notation Excel may treat differently depending on locale.
        return java.math.BigDecimal.valueOf(value).stripTrailingZeros().toPlainString();
    }

    private static int dateStyle(int jdbcType) {
        return switch (jdbcType) {
            case Types.DATE -> 1;
            case Types.TIMESTAMP, Types.TIMESTAMP_WITH_TIMEZONE -> 2;
            case Types.TIME, Types.TIME_WITH_TIMEZONE -> 3;
            default -> 0;
        };
    }

    private static boolean isNumericType(int jdbcType) {
        return switch (jdbcType) {
            case Types.TINYINT, Types.SMALLINT, Types.INTEGER, Types.BIGINT,
                 Types.DECIMAL, Types.NUMERIC, Types.FLOAT, Types.REAL, Types.DOUBLE -> true;
            default -> false;
        };
    }

    /**
     * Cuts a cell's text to Excel's ceiling, appending a marker with the omitted count.
     *
     * <p>The marker is counted inside the ceiling rather than appended past it: a cell of 32,767
     * characters plus a marker is still larger than Excel allows and makes the whole workbook
     * unopenable, so the visible loss does not get to cost the user the file.
     */
    static String truncateCellText(String text) {
        if (text.length() <= EXCEL_MAX_CELL_TEXT) {
            return text;
        }
        // Size the room using the longest possible count so one pass is always enough; the real marker
        // can only be shorter than the one that reserved the space.
        int room = EXCEL_MAX_CELL_TEXT - (CELL_TRUNCATION_PREFIX + text.length() + CELL_TRUNCATION_SUFFIX).length();
        int keep = Math.max(1, room);
        long omitted = text.length() - keep;
        return text.substring(0, keep) + CELL_TRUNCATION_PREFIX + omitted + CELL_TRUNCATION_SUFFIX;
    }

    // ------------------------------------------------------------------
    // package assembly
    // ------------------------------------------------------------------

    private void assembleWorkbook() throws IOException {
        if (sheetFiles.isEmpty()) {
            throw new IOException("no worksheet was produced");
        }

        try (ZipOutputStream zip = new ZipOutputStream(
                new BufferedOutputStream(Files.newOutputStream(target), 64 * 1024))) {

            writeEntry(zip, "[Content_Types].xml", contentTypes(sheetFiles.size()));
            writeEntry(zip, "_rels/.rels", packageRelationships());
            writeEntry(zip, "xl/workbook.xml", workbook(sheetFiles.size()));
            writeEntry(zip, "xl/_rels/workbook.xml.rels", workbookRelationships(sheetFiles.size()));
            writeEntry(zip, "xl/styles.xml", stylesXml());

            for (int i = 0; i < sheetFiles.size(); i++) {
                ZipEntry entry = new ZipEntry("xl/worksheets/sheet" + (i + 1) + ".xml");
                zip.putNextEntry(entry);
                Files.copy(sheetFiles.get(i), zip);
                zip.closeEntry();
            }
        }

        Log.debug("Wrote an xlsx workbook with %d worksheet(s) to %s", sheetFiles.size(), target);
    }

    private static void writeEntry(ZipOutputStream zip, String name, String content) throws IOException {
        zip.putNextEntry(new ZipEntry(name));
        zip.write(content.getBytes(StandardCharsets.UTF_8));
        zip.closeEntry();
    }

    private static String contentTypes(int sheetCount) {
        StringBuilder xml = new StringBuilder(512);
        xml.append("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>");
        xml.append("<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">");
        xml.append("<Default Extension=\"rels\" ")
                .append("ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>");
        xml.append("<Default Extension=\"xml\" ContentType=\"application/xml\"/>");
        xml.append("<Override PartName=\"/xl/workbook.xml\" ContentType=\"")
                .append("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>");
        xml.append("<Override PartName=\"/xl/styles.xml\" ContentType=\"")
                .append("application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml\"/>");
        for (int i = 1; i <= sheetCount; i++) {
            xml.append("<Override PartName=\"/xl/worksheets/sheet").append(i).append(".xml\" ContentType=\"")
                    .append("application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>");
        }
        return xml.append("</Types>").toString();
    }

    private static String packageRelationships() {
        return "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                + "<Relationships xmlns=\"" + PACKAGE_RELATIONSHIPS_NAMESPACE + "\">"
                + "<Relationship Id=\"rId1\" Type=\"" + RELATIONSHIPS_NAMESPACE + "/officeDocument\" "
                + "Target=\"xl/workbook.xml\"/>"
                + "</Relationships>";
    }

    private static String workbook(int sheetCount) {
        StringBuilder xml = new StringBuilder(256);
        xml.append("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>");
        xml.append("<workbook xmlns=\"").append(WORKSHEET_NAMESPACE)
                .append("\" xmlns:r=\"").append(RELATIONSHIPS_NAMESPACE).append("\"><sheets>");
        for (int i = 1; i <= sheetCount; i++) {
            xml.append("<sheet name=\"Sheet").append(i).append("\" sheetId=\"").append(i)
                    .append("\" r:id=\"rId").append(i).append("\"/>");
        }
        return xml.append("</sheets></workbook>").toString();
    }

    private static String workbookRelationships(int sheetCount) {
        StringBuilder xml = new StringBuilder(256);
        xml.append("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>");
        xml.append("<Relationships xmlns=\"").append(PACKAGE_RELATIONSHIPS_NAMESPACE).append("\">");
        for (int i = 1; i <= sheetCount; i++) {
            xml.append("<Relationship Id=\"rId").append(i).append("\" Type=\"").append(RELATIONSHIPS_NAMESPACE)
                    .append("/worksheet\" Target=\"worksheets/sheet").append(i).append(".xml\"/>");
        }
        xml.append("<Relationship Id=\"rId").append(sheetCount + 1).append("\" Type=\"")
                .append(RELATIONSHIPS_NAMESPACE).append("/styles\" Target=\"styles.xml\"/>");
        return xml.append("</Relationships>").toString();
    }

    /** Stylesheet holding the three number formats the typed date/time cells reference. */
    private static String stylesXml() {
        return "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                + "<styleSheet xmlns=\"" + WORKSHEET_NAMESPACE + "\">"
                + "<numFmts count=\"3\">"
                + "<numFmt numFmtId=\"164\" formatCode=\"yyyy-mm-dd\"/>"
                + "<numFmt numFmtId=\"165\" formatCode=\"yyyy-mm-dd hh:mm:ss\"/>"
                + "<numFmt numFmtId=\"166\" formatCode=\"hh:mm:ss\"/>"
                + "</numFmts>"
                + "<fonts count=\"1\"><font><sz val=\"11\"/><name val=\"Calibri\"/></font></fonts>"
                + "<fills count=\"1\"><fill><patternFill patternType=\"none\"/></fill></fills>"
                + "<borders count=\"1\"><border/></borders>"
                + "<cellStyleXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\"/></cellStyleXfs>"
                + "<cellXfs count=\"4\">"
                + "<xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\"/>"
                + "<xf numFmtId=\"164\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\" applyNumberFormat=\"1\"/>"
                + "<xf numFmtId=\"165\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\" applyNumberFormat=\"1\"/>"
                + "<xf numFmtId=\"166\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\" applyNumberFormat=\"1\"/>"
                + "</cellXfs>"
                + "<cellStyles count=\"1\"><cellStyle name=\"Normal\" xfId=\"0\" builtinId=\"0\"/></cellStyles>"
                + "</styleSheet>";
    }

    // ------------------------------------------------------------------
    // helpers
    // ------------------------------------------------------------------

    /** Converts a one-based column index to spreadsheet letters: 1 to A, 27 to AA. */
    static String columnLetter(int index) {
        StringBuilder letters = new StringBuilder(3);
        int remaining = index;
        while (remaining > 0) {
            int digit = (remaining - 1) % 26;
            letters.insert(0, (char) ('A' + digit));
            remaining = (remaining - 1) / 26;
        }
        return letters.toString();
    }

    /**
     * Escapes text for XML content.
     *
     * Control characters below 0x20 are dropped rather than escaped. XML 1.0 has no valid
     * representation for them, and a single one anywhere in the sheet makes Excel refuse to open the
     * whole workbook - so silently losing one character beats producing a file that cannot be read.
     */
    static String escapeXml(String text) {
        StringBuilder out = new StringBuilder(text.length() + 16);
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            switch (c) {
                case '&' -> out.append("&amp;");
                case '<' -> out.append("&lt;");
                case '>' -> out.append("&gt;");
                case '"' -> out.append("&quot;");
                case '\'' -> out.append("&apos;");
                default -> {
                    if (c == '\t' || c == '\n' || c == '\r' || c >= 0x20) {
                        out.append(c);
                    }
                }
            }
        }
        return out.toString();
    }
}
