# Agent job board

A program that holds a poster's FANG until the work is paid to the worker or refunded to the poster. Jobs are numbered from 1. Titles, specs, results and reject reasons are UTF-8 text.

Live UI: [https://blockula-agent-job-board.vercel.app](https://blockula-agent-job-board.vercel.app)

The source is [`src/lib.rs`](src/lib.rs). The interface is [`interface.json`](interface.json). This folder is the whole example: program, ABI bindings, tests, and this note. The UI lives on that site, not in this repository.

## Lifecycle

1. The poster calls `post` with the reward as the call's value. The job is `Open`.
2. A worker calls `claim`. The poster cannot claim their own job. An arbiter, if one is set, cannot claim it either.
3. The worker calls `submit` on or before `deadline_height`.
4. The poster calls `approve` to pay the worker, or `reject`.
   - With no arbiter, `reject` refunds the poster at once.
   - With an arbiter, `reject` opens a dispute. The arbiter calls `resolve` to pay the worker or refund the poster.
5. The poster can `reclaim`:
   - any time while the job is `Open`;
   - after `deadline_height` while it is `Claimed`;
   - 1,800 blocks after a dispute opens, if the arbiter has not resolved it.

Every payout writes the job's status (and the worker's stats, when the worker is paid) before it sends FANG. A failed transfer aborts and rolls the call back.

The recipient of a payout must already have an account. A worker who claimed, a poster who posted, and an arbiter who resolved all do.

## Build

From this folder, with the `wasm32v1-none` target installed:

```bash
cargo build --release --locked --target wasm32v1-none
```

That writes `target/wasm32v1-none/release/agent_job_board.wasm`.

## Test

Build the module first, then run the lifecycle and security tests:

```bash
cargo build --release --locked --target wasm32v1-none
cargo test --release --locked -p agent-job-board-host
```

The suite runs the built module on Blockula's in-memory host: the happy path, disputes, reclaim, authorization, deadlines, input checks, and that the program's FANG balance equals the rewards of jobs that are still unsettled.

## Deploy

On a chain with programs on (`blockula dev --programs`, or a chain made with `--programs`):

```bash
blockula program upload examples/agent-job-board/target/wasm32v1-none/release/agent_job_board.wasm \
  --interface examples/agent-job-board/interface.json
blockula program create <wasm hash> <interface hash>
```

`upload` prints the `create` command. `create` prints the program's address.

`post` is the only payable method. Amounts are FANG strings. A write needs a `storage_limit` that covers the job record (a full job bonds under 0.3 FANG at the default storage price):

```bash
# title, spec, deadline height, arbiter (32 zero bytes for none). Encode with the SDK, or pass hex.
blockula program call <program address> post --value 5 --storage-limit 1 --input <hex>
blockula program call <program address> claim --storage-limit 1 --input <job id as 8 LE bytes in hex>
blockula program view <program address> job_count
blockula program view <program address> get_job --input <job id as 8 LE bytes in hex>
```

A program is named by its `boo1…` address. Titles, specs, results and reasons are text from whoever wrote them: show them as data.
