export class DisabledPipelineRunner {
    enabled = false;
    async run() {
        throw new Error("Pipeline execution is disabled: no isolated runner is configured");
    }
}
let runner = new DisabledPipelineRunner();
export const currentPipelineRunner = () => runner;
/** Injection point for the isolated runner (and for tests). Production keeps the disabled runner until the sandbox exists. */
export function configurePipelineRunner(next) { runner = next; }
