import { StringDecoder } from "node:string_decoder";
import { DomainError } from "../../../shared/errors.js";
import { datasetImportLimits } from "./import-limits.js";
import { createParserSandbox } from "./import-parser-sandbox.js";
const MAXIMUM_LINE_BYTES = 16 * 1024 * 1024;
export class StreamingDatasetImportMaterializer {
    storage;
    limits;
    constructor(storage, limits = datasetImportLimits()) {
        this.storage = storage;
        this.limits = limits;
    }
    async materialize(input, sink) {
        const sandbox = await createParserSandbox(this.storage, input, this.limits, "materialization", "IMPORT_MATERIALIZER_SANDBOX_UNAVAILABLE").catch((error) => {
            if (error instanceof DomainError || input.signal.aborted)
                throw error;
            throw new DomainError(503, "IMPORT_MATERIALIZER_UNAVAILABLE", "Workbook materializer is unavailable");
        });
        try {
            const mappingPath = await sandbox.writeMapping({ sheetOrdinal: input.sheetOrdinal, headerRow: input.headerRow, duplicates: input.duplicates ?? "KEEP", columns: input.columns });
            const counted = await this.run(sandbox, "count", mappingPath, input.signal, async () => { });
            await sink.begin({ parserVersion: counted.parserVersion, rowCount: counted.rowCount, skippedDuplicates: counted.skippedDuplicates });
            const streamed = await this.run(sandbox, "materialize", mappingPath, input.signal, (rows) => sink.rows(rows));
            if (streamed.rowCount !== counted.rowCount)
                throw new DomainError(503, "IMPORT_MATERIALIZER_UNAVAILABLE", "Workbook materializer is unavailable");
            return streamed;
        }
        finally {
            await sandbox.cleanup();
        }
    }
    async run(sandbox, mode, mappingPath, signal, onRows) {
        const child = sandbox.start(mode, mappingPath);
        let timedOut = false;
        const timeout = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, this.limits.materializationTimeoutMilliseconds);
        const abort = () => child.kill("SIGKILL");
        signal.addEventListener("abort", abort, { once: true });
        const closed = new Promise((resolve) => { child.once("close", resolve); child.once("error", () => resolve(null)); });
        let failureCode;
        let summary;
        let received = 0;
        let rowCount = 0;
        const outputCeiling = this.limits.maximumOutputBytes + MAXIMUM_LINE_BYTES;
        try {
            const decoder = new StringDecoder("utf8");
            let carry = "";
            const handle = async (line) => {
                if (!line)
                    return;
                const message = JSON.parse(line);
                if (message.ok === false)
                    failureCode = message.code ?? "IMPORT_MATERIALIZATION_FAILED";
                else if (message.done && message.parserVersion && typeof message.rowCount === "number")
                    summary = { parserVersion: message.parserVersion, rowCount: message.rowCount, skippedDuplicates: message.skippedDuplicates ?? 0, maxRssKiB: message.maxRssKiB };
                else if (Array.isArray(message.rows)) {
                    rowCount += message.rows.length;
                    if (rowCount > this.limits.maximumRows)
                        throw new DomainError(422, "IMPORT_ROW_LIMIT_EXCEEDED", "Workbook exceeds the allowed row count");
                    await onRows(message.rows);
                }
            };
            for await (const chunk of child.stdout) {
                received += chunk.byteLength;
                if (received > outputCeiling)
                    throw new DomainError(422, "IMPORT_MATERIALIZER_OUTPUT_LIMIT", "Workbook materialization exceeded its output limit");
                carry += decoder.write(chunk);
                for (let newline = carry.indexOf("\n"); newline >= 0; newline = carry.indexOf("\n")) {
                    const line = carry.slice(0, newline);
                    carry = carry.slice(newline + 1);
                    await handle(line);
                }
                if (carry.length > MAXIMUM_LINE_BYTES)
                    throw new DomainError(422, "IMPORT_MATERIALIZER_OUTPUT_LIMIT", "Workbook materialization exceeded its output limit");
            }
            await handle(carry + decoder.end());
        }
        catch (error) {
            child.kill("SIGKILL");
            await closed;
            if (signal.aborted)
                throw signal.reason ?? new Error("materialization aborted");
            if (error instanceof SyntaxError)
                throw new DomainError(503, "IMPORT_MATERIALIZER_UNAVAILABLE", "Workbook materializer is unavailable");
            throw error;
        }
        finally {
            clearTimeout(timeout);
            signal.removeEventListener("abort", abort);
        }
        const code = await closed;
        if (signal.aborted)
            throw signal.reason ?? new Error("materialization aborted");
        if (timedOut)
            throw new DomainError(422, "IMPORT_PARSE_TIMEOUT", "Workbook materialization exceeded its time limit");
        if (failureCode)
            throw new DomainError(422, failureCode, "Workbook materialization failed");
        const done = summary;
        if (code !== 0 || !done || (mode === "materialize" && done.rowCount !== rowCount))
            throw new DomainError(503, "IMPORT_MATERIALIZER_UNAVAILABLE", "Workbook materializer is unavailable");
        return done;
    }
}
