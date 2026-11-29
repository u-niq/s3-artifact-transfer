// Entry point of the upload action (runs.main in action.yml).
import { main } from "../lib/common.ts";
import { run } from "./upload.ts";

await main(run);
