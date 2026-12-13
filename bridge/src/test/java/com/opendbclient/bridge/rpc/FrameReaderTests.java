package com.opendbclient.bridge.rpc;

import java.io.IOException;
import java.io.StringReader;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.TestRunner;

/**
 * Tests for {@link FrameReader}, the bounded replacement for {@code readLine()}.
 *
 * <p>The properties worth protecting are the boundary ones, because they cannot be observed
 * through the RPC server without pushing 16 MiB through a pipe: a frame exactly at the limit is
 * accepted, one character more is rejected, and CRLF and end-of-stream behave like the old reader.
 */
public final class FrameReaderTests {

    private FrameReaderTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("reads consecutive newline-delimited frames", FrameReaderTests::readsConsecutiveFrames);
        runner.test("strips the carriage return of a CRLF frame", FrameReaderTests::stripsCarriageReturn);
        runner.test("returns a final unterminated frame at end of stream", FrameReaderTests::finalFrameWithoutNewline);
        runner.test("returns null at end of stream", FrameReaderTests::endOfStream);
        runner.test("rejects a frame longer than the limit", FrameReaderTests::rejectsOversizedFrame);
        runner.test("accepts a frame exactly at the limit", FrameReaderTests::acceptsFrameAtLimit);
    }

    private static void readsConsecutiveFrames() throws IOException {
        FrameReader reader = new FrameReader(new StringReader("one\ntwo\nthree\n"), RpcServer.MAX_FRAME_BYTES);
        Assert.equal("one", reader.readFrame(), "first frame");
        Assert.equal("two", reader.readFrame(), "second frame");
        Assert.equal("three", reader.readFrame(), "third frame");
        Assert.isNull(reader.readFrame(), "end of stream after the last terminator");
    }

    private static void stripsCarriageReturn() throws IOException {
        FrameReader reader = new FrameReader(new StringReader("one\r\ntwo\r\n"), RpcServer.MAX_FRAME_BYTES);
        Assert.equal("one", reader.readFrame(), "a CRLF terminator must not leave '\\r' in the frame");
        Assert.equal("two", reader.readFrame(), "the second CRLF frame is clean too");
    }

    private static void finalFrameWithoutNewline() throws IOException {
        FrameReader reader = new FrameReader(new StringReader("tail"), RpcServer.MAX_FRAME_BYTES);
        Assert.equal("tail", reader.readFrame(), "a peer that closes without a trailing newline still delivers its last frame");
        Assert.isNull(reader.readFrame(), "then the stream is exhausted");
    }

    private static void endOfStream() throws IOException {
        Assert.isNull(new FrameReader(new StringReader(""), RpcServer.MAX_FRAME_BYTES).readFrame(), "an empty stream has no frames");
    }

    private static void rejectsOversizedFrame() {
        FrameReader reader = new FrameReader(new StringReader("0123456789\n"), 8);
        try {
            reader.readFrame();
            throw new AssertionError("a frame one character over the limit must be refused");
        } catch (FrameReader.FrameTooLongException expected) {
            Assert.that(expected.getMessage().contains("8"),
                    "the error names the limit, got: " + expected.getMessage());
        } catch (IOException other) {
            throw new AssertionError("expected FrameTooLongException, got " + other, other);
        }
    }

    private static void acceptsFrameAtLimit() throws IOException {
        FrameReader reader = new FrameReader(new StringReader("01234567\n"), 8);
        Assert.equal("01234567", reader.readFrame(), "a frame exactly at the limit is still valid");
    }
}
