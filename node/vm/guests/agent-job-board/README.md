# Agent job board

A program that holds a poster's FANG until the work is paid to the worker or refunded to the poster. Jobs are numbered from 1. Titles, specs, results and reject reasons are UTF-8 text.

The source is [`src/lib.rs`](src/lib.rs). The built module and its interface live with the other guests, in [`../../tests/programs/`](../../tests/programs/).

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

From `node/vm/guests/`:

```bash
./build.sh
```

That writes `agent_job_board.wasm` to `node/vm/tests/programs/` and records its hash in `SHA256SUMS`. `./build.sh --check` rebuilds from scratch and fails unless the committed module matches byte for byte.

## Test

From `node/vm/`:

```bash
cargo test --release --locked --test agent_job_board
```

The suite runs the committed module on the in-memory host: the happy path, disputes, reclaim, authorization, deadlines, input checks, and that the program's FANG balance equals the rewards of jobs that are still unsettled.

## Deploy

On a chain with programs on (`blockula dev --programs`, or a chain made with `--programs`):

```bash
blockula program upload node/vm/tests/programs/agent_job_board.wasm \
  --interface node/vm/tests/programs/agent_job_board.iface.json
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
