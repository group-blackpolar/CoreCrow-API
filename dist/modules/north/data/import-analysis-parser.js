import { DomainError } from "../../../shared/errors.js";
import { datasetImportLimits } from "./import-limits.js";
import { createParserSandbox } from "./import-parser-sandbox.js";
const MAXIMUM_ANALYSIS_OUTPUT_BYTES = 8 * 1024 * 1024;
export class StreamingDatasetImportAnalyzer {
    storage;
    limits;
    constructor(storage, limits = datasetImportLimits()) {
        this.storage = storage;
        this.limits = limits;
    }
    async analyze(input) {
        const sandbox = await createParserSandbox(this.storage, input, this.limits, "analysis", "IMPORT_ANALYZER_SANDBOX_UNAVAILABLE").catch((error) => {
            if (error instanceof DomainError || input.signal.aborted)
                throw error;
            throw new DomainError(503, "IMPORT_ANALYZER_UNAVAILABLE", "Workbook analyzer is unavailable");
        });
        try {
            return await new Promise((resolve, reject) => {
                const child = sandbox.start("analyze");
                const output = [];
                let outputBytes = 0;
                let outputExceeded = false;
                let timedOut = false;
                const timeout = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, this.limits.analysisTimeoutMilliseconds);
                const abort = () => child.kill("SIGKILL");
                input.signal.addEventListener("abort", abort, { once: true });
                child.stdout.on("data", (chunk) => {
                    outputBytes += chunk.byteLength;
                    if (outputBytes > MAXIMUM_ANALYSIS_OUTPUT_BYTES) {
                        outputExceeded = true;
                        child.kill("SIGKILL");
                        return;
                    }
                    output.push(chunk);
                });
                child.once("error", reject);
                child.once("close", (code) => {
                    clearTimeout(timeout);
                    input.signal.removeEventListener("abort", abort);
                    if (input.signal.aborted)
                        return reject(input.signal.reason ?? new Error("analysis aborted"));
                    if (timedOut)
                        return reject(new DomainError(422, "IMPORT_PARSE_TIMEOUT", "Workbook analysis exceeded its time limit"));
                    if (outputExceeded)
                        return reject(new DomainError(503, "IMPORT_ANALYZER_OUTPUT_LIMIT", "Workbook analyzer response exceeded its limit"));
                    try {
                        const parsed = JSON.parse(Buffer.concat(output).toString("utf8"));
                        if (code === 0 && parsed.ok && parsed.parserVersion && parsed.workbook)
                            resolve({ parserVersion: parsed.parserVersion, workbook: parsed.workbook });
                        else
                            reject(new DomainError(422, parsed.code ?? "IMPORT_ANALYZER_FAILED", "Workbook analysis failed"));
                    }
                    catch {
                        reject(new DomainError(503, "IMPORT_ANALYZER_UNAVAILABLE", "Workbook analyzer is unavailable"));
                    }
                });
            });
        }
        catch (error) {
            if (error instanceof DomainError || input.signal.aborted)
                throw error;
            throw new DomainError(503, "IMPORT_ANALYZER_UNAVAILABLE", "Workbook analyzer is unavailable");
        }
        finally {
            await sandbox.cleanup();
        }
    }
}
export class UnconfiguredDatasetImportAnalyzer {
    analyze() { return Promise.reject(new DomainError(503, "IMPORT_ANALYZER_UNAVAILABLE", "Workbook analyzer is not configured")); }
}
