// Entry point of the download action (runs.main in action.yml).
import { main } from "../lib/common.ts";
import { run } from "./download.ts";

await main(run);
