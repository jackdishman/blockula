// `/api/status` and friends are large `json!` literals.
#![recursion_limit = "256"]

mod api;
mod beacon;
mod chain;
mod checkpoints;
mod cli_net;
mod consensus;
mod contrib_cli;
mod crypto;
mod dev_browser;
mod econ;
mod epochs;
mod genesis_builder;
mod ghost;
mod ghost_cli;
mod github;
mod gov_cli;
mod governance;
mod launch_cli;
mod snapshot;
mod staking;
mod state;
mod store;
mod node;
mod params;
mod pq;
mod poc;
mod program_cli;
mod programs;
mod protection;
mod pulse;
mod release_cli;
mod replay;
mod setup_cli;
mod status_cli;
mod types;
mod upgrade;
mod validator_cli;
mod view;
mod wallet;
mod webapp;

#[cfg(test)]
mod sim;
#[cfg(test)] mod kat;
#[path = "invariants_tests.rs"]
#[cfg(test)]
mod invariants;

use anyhow::Result;
use chain::{Chain, SummonOpts};
use clap::{Args, Parser, Subcommand};
use cli_net::blockula_dir;
use node::NetOpts;
use std::path::PathBuf;

/// `blockula --help`'s tagline, in the brand wording (D10): "post-quantum
/// signatures (ML-DSA-65)", and no "never dies" on a surface people read before they take a risk.
const ABOUT: &str = "🧛 Blockula: a blockchain with post-quantum signatures (ML-DSA-65)";

#[derive(Parser)]
#[command(name = "blockula", version, about = ABOUT)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Args, Clone)]
struct Net {
    /// Interface to listen on for HTTP and p2p: 127.0.0.1 (default), 0.0.0.0 or :: for servers.
    /// --http-bind and --p2p-bind set one of them apart
    #[arg(long, default_value = "127.0.0.1")]
    bind: String,
    /// Interface the HTTP API listens on (default: --bind). A validator's stays private: keep it
    /// on 127.0.0.1, or a private network its own full nodes reach
    #[arg(long)]
    http_bind: Option<String>,
    /// Interface p2p listens on (default: --bind). A validator on a public chain needs 0.0.0.0
    /// (or ::) here, so the other validators can dial it
    #[arg(long)]
    p2p_bind: Option<String>,
    /// IP of a proxy or full node whose `X-Blockula-Client-IP` header is trusted for faucet/tx
    /// rate limits (repeatable)
    #[arg(long = "trusted-forwarder")]
    trusted_forwarders: Vec<std::net::IpAddr>,
    /// Reverse-proxy header holding the real client IP (e.g. `fly-client-ip`, `x-real-ip`). Only
    /// set this when every request reaches the node through that proxy; otherwise clients can
    /// spoof it. A request without it is limited as the proxy's own IP
    #[arg(long)]
    client_ip_header: Option<String>,
    /// Proxies that append to --client-ip-header (`x-forwarded-for`): the client is this many
    /// entries from the right, counted over every line of the header in order (entries further
    /// left are the client's own say)
    #[arg(long, default_value_t = 1, value_parser = clap::value_parser!(u64).range(1..=16))]
    client_ip_hops: u64,
    /// HTTP peer to sync from and forward txs/faucet requests to (repeatable). Replaces the
    /// genesis validators' http addresses entirely (e.g. http://blockula-v0.internal:7070).
    #[arg(long = "peer-http")]
    peer_http: Vec<String>,
    /// Skip the double-signing guards (missing consensus journal, machine.lock mismatch) and
    /// clear a recorded slashing-protection stop (double-sign-halt.json). Only after you've
    /// proven no other copy of this validator.key is running.
    #[arg(long = "i-know-this-key-is-not-running-elsewhere")]
    force_key: bool,
    /// Replay the whole chain from genesis instead of fast-syncing from a certified snapshot
    #[arg(long)]
    full: bool,
    /// Keep only the last N blocks (and their certificates) on disk; older log segments are
    /// deleted. Validators keep about two days by default; full nodes keep everything.
    #[arg(long, conflicts_with = "archive")]
    prune_blocks: Option<u64>,
    /// Keep every block (an archive node), also on a validator
    #[arg(long)]
    archive: bool,
    /// HTTP reads allowed per client IP per second (0: unlimited); loopback isn't limited.
    /// Behind a reverse proxy, set --client-ip-header too, or every client shares the proxy's budget
    #[arg(long, default_value_t = api::READ_RPS)]
    read_rps: u32,
    /// Burst of HTTP reads a client IP may make at once
    #[arg(long, default_value_t = api::READ_BURST)]
    read_burst: u32,
    /// Longest an HTTP request may take, in seconds
    #[arg(long, default_value_t = api::HTTP_TIMEOUT.as_secs())]
    http_timeout_secs: u64,
    /// Serve `POST /api/program/{address}/view` (a program's read-only methods, run on this node
    /// for whoever asks) from a validator. Full nodes serve it without the flag; a validator's
    /// HTTP is private by convention, and a view runs a VM for the caller (docs/PROGRAMS-V0.md §8.2)
    #[arg(long)]
    program_views: bool,
    /// The most fuel one program view may use (default: the transaction maximum; at most what a
    /// transaction may declare, 20,000,000). A view never gets more than the chain's current
    /// `program_max_tx_fuel` either, so lowering that parameter lowers this at once
    #[arg(long, value_parser = clap::value_parser!(u64).range(1..=blockula_vm::meter::MAX_TX_FUEL))]
    view_max_fuel: Option<u64>,
    /// Execute this height, then stop: validators exit (code 10) and don't vote past it, full
    /// nodes keep serving reads. For coordinated restarts and incidents (docs/OPERATIONS.md)
    #[arg(long)]
    halt_height: Option<u64>,
    /// The whole network is halted with its last block at this height, and you've checked: while
    /// this validator is at that height and no HTTP peer answers, slashing protection's restart
    /// rule may sign again after its escape time without a peer confirming it (docs/OPERATIONS.md).
    /// Applies at that height only; remove it once the network runs again
    #[arg(long)]
    network_halted_at: Option<u64>,
    /// An account the pulse (`/api/status`' `pulse`, `/metrics`' blockula_accounts_active) doesn't
    /// count as people: an address or a .boo name (its owner at the time), e.g. a house bot. Repeat
    /// it or separate them with commas. Validators, programs and system accounts are never counted
    #[arg(long = "pulse-exclude", value_name = "ADDRESS|NAME", value_delimiter = ',', value_parser = pulse::parse_exclude)]
    pulse_exclude: Vec<String>,
    /// The donation service the wallet this node serves may reach (its /donate and /donations
    /// pages): an https origin with no path, or `off`. Not set, it is Blockula's own
    /// (https://blockula-donations.fly.dev) on Blockula's own chain (blockula-demo-2) and off on
    /// every other chain. BLOCKULA_DONATIONS sets it too; the flag wins
    #[arg(long, value_name = "ORIGIN|off", value_parser = wallet::Donations::parse)]
    donations: Option<wallet::Donations>,
}

#[derive(Subcommand)]
enum Cmd {
    /// Create your own chain: name it, choose who can reach it and how it runs, and start it. It
    /// asks a step at a time, or takes every answer as a flag with --yes
    #[command(alias = "launch")]
    Create {
        #[command(flatten)]
        args: launch_cli::CreateArgs,
    },
    /// Start a local single-validator dev chain with a faucet and the built-in explorer
    Dev {
        #[arg(long, default_value = "7070")]
        port: u16,
        /// Wipe the dev chain and start fresh
        #[arg(long)]
        reset: bool,
        /// Open the wallet (or explorer if no wallet is built in) once the node is ready
        #[arg(long)]
        open: bool,
        /// Start a new dev chain with programs on from block 1 (protocol v2 and the `programs`
        /// feature in its genesis), to upload, create, call and view WebAssembly programs with
        /// `blockula program`. A chain already made without it keeps its genesis: add --reset.
        /// Programs are experimental and not yet audited: a chain made with them now may need to be
        /// recreated after an update
        #[arg(long)]
        programs: bool,
        /// Start a new dev chain with Ghost Mode (shielded transfers) on from block 1: the `ghost`
        /// feature in its genesis and a pool cap of 1,000,000 FANG, to shield, send privately and
        /// unshield with `blockula ghost`. A chain already made without it keeps its genesis: add
        /// --reset. Ghost Mode is NOT AUDITED and for local testing only: a chain made with it now
        /// may need to be recreated after an update
        #[arg(long)]
        ghost: bool,
        #[command(flatten)]
        net: Net,
    },
    /// Create a brand-new chain of your own (genesis + validator keys)
    Summon {
        chain_id: String,
        #[arg(long)]
        home: Option<PathBuf>,
        #[arg(long)]
        no_faucet: bool,
        /// Milliseconds between blocks. 5 seconds keeps an idle validator's traffic and a node's
        /// disk growth to about a fifth of 1-second blocks (docs/CREATE.md); 1000 for faster blocks
        #[arg(long, default_value = "5000")]
        block_time_ms: u64,
        /// Number of genesis validators. With N > 1, `home/v0 … home/vN-1` are created.
        #[arg(long, default_value = "1")]
        validators: usize,
        /// Season 0 validator admin account (repeatable). Default: the first validator's account.
        #[arg(long = "admin")]
        admins: Vec<String>,
        /// Blocks per epoch; the validator set changes only at epoch boundaries (default: about
        /// 10 minutes of blocks)
        #[arg(long)]
        epoch_blocks: Option<u64>,
        /// Where other machines reach this chain's validators: this machine's IP or DNS name (a
        /// Tailscale address works). Validator i is published at port 30300+i (p2p) and 7070+i
        /// (HTTP). Default: 127.0.0.1, for a chain on this machine only
        #[arg(long)]
        host: Option<String>,
        /// Minimum validator bond in FANG (default: 50 with a faucet, 10000 without)
        #[arg(long)]
        min_bond: Option<String>,
        /// Séance length in blocks (default: ~7 days)
        #[arg(long)]
        seance_blocks: Option<u64>,
        /// Blocks a verified claim waits before it's judged (default: ~30 days)
        #[arg(long)]
        claim_maturity_blocks: Option<u64>,
        /// Blocks contribution rewards vest over (default: ~90 days)
        #[arg(long)]
        vesting_blocks: Option<u64>,
        /// Address prefix: `boo` (mainnet) or `tboo` (public testnets)
        #[arg(long, default_value = "boo")]
        address_prefix: String,
        /// `blockula dev`'s short durations (`ChainParams::dev_overrides`): unbonding in a few
        /// minutes, votes in a minute, a 20-second timelock, a 10 FANG proposal deposit, spends
        /// open at once. For local multi-validator chains that exercise those flows end to end.
        #[arg(long)]
        dev_durations: bool,
        /// Programs on from block 1: protocol v2 and the `programs` feature in the genesis, so
        /// anyone can upload, create and call WebAssembly programs (`blockula program`). Without
        /// it the chain starts as before, and governance can switch programs on later. Programs are
        /// experimental and not yet audited: a chain made with them now may need to be recreated
        /// after an update
        #[arg(long)]
        programs: bool,
        /// The chain's name, as wallets and explorers show it ("Jack in the Block"). Up to 48
        /// bytes. The genesis hash binds it
        #[arg(long)]
        name: Option<String>,
        /// A sentence about the chain, shown under its name. Up to 280 bytes; needs --name
        #[arg(long, requires = "name")]
        description: Option<String>,
        /// The chain's ticker: 2–8 characters, A–Z and 0–9 (default FANG). Wallets and explorers
        /// show amounts in it; the protocol still counts in drops (a billion to one)
        #[arg(long)]
        token: Option<String>,
    },
    /// Run a validator (a home with validator.key) or a joined full node
    Run {
        #[arg(long)]
        home: PathBuf,
        /// HTTP port (default: from the advertised http_addr for validators, 7171 for full nodes)
        #[arg(long)]
        port: Option<u16>,
        /// p2p preset: `local` (private IPs allowed) or `recommended` (public networks).
        /// Default: local if this validator's advertised p2p address is private.
        #[arg(long)]
        p2p_preset: Option<String>,
        #[command(flatten)]
        net: Net,
    },
    /// Join an existing chain as a full node: sync finalized blocks from validators and serve the API
    Join {
        /// genesis.json path, or a validator's HTTP URL (e.g. http://127.0.0.1:7070)
        #[arg(long)]
        genesis: String,
        #[arg(long)]
        home: PathBuf,
        #[arg(long, default_value = "7171")]
        port: u16,
        /// Refuse to join unless genesis hashes to this (printed by `summon`, in /api/status).
        /// Required unless this release knows the chain id
        #[arg(long)]
        genesis_hash: Option<String>,
        /// Trusted checkpoint HEIGHT:HASH[:SET_HASH[:TIMESTAMP_MS]] (repeatable): snapshots and
        /// blocks that contradict it are refused, and its age counts from its block's time. Get
        /// one from sources you trust (`blockula checkpoint`)
        #[arg(long = "checkpoint", value_parser = checkpoints::Checkpoint::parse)]
        checkpoints: Vec<checkpoints::Checkpoint>,
        /// Sync even when the newest trusted checkpoint is older than the weak-subjectivity
        /// period (OPERATIONS.md "Weak subjectivity")
        #[arg(long)]
        allow_stale_checkpoint: bool,
        #[command(flatten)]
        net: Net,
    },
    /// Print a checkpoint (HEIGHT:HASH:SET_HASH:TIMESTAMP_MS) that several nodes agree on, for
    /// `join --checkpoint` and node/checkpoints/*.json; or, with --genesis, a genesis file's hash
    Checkpoint {
        /// A node's HTTP URL (repeat it: ask nodes run by independent operators)
        #[arg(long = "peer", required_unless_present = "genesis")]
        peers: Vec<String>,
        /// Height (default: the newest epoch boundary every peer has finalized)
        #[arg(long)]
        height: Option<u64>,
        /// Print the genesis hash of this genesis.json instead
        #[arg(long, conflicts_with_all = ["peers", "height"])]
        genesis: Option<PathBuf>,
        /// Print the JSON entry for node/checkpoints/<chain id>.json
        #[arg(long)]
        json: bool,
        /// Refuse unless the peers serve this genesis (hex): for a node whose genesis you hold
        #[arg(long, conflicts_with = "genesis")]
        genesis_hash: Option<String>,
    },
    /// Print a node's own state as one line of JSON: its /api/status and what its /metrics say
    /// about it (its validator, process start, p2p peers, whether it signs). For scripts on the
    /// node's machine, which has no curl (deploy/restart-gate.sh)
    Status {
        /// The node's HTTP URL
        #[arg(long, default_value = "http://localhost:7070")]
        rpc: String,
        /// Pretty-print the JSON output for interactive inspection
        #[arg(long)]
        pretty: bool,
        /// Exit non-zero if the node is halted, syncing, jailed, stale, or (for a validator) not signing
        #[arg(long)]
        check: bool,
        /// Fail the health check when head_age_ms exceeds this many milliseconds (implies --check)
        #[arg(long, value_name = "MS")]
        max_head_age_ms: Option<u64>,
    },
    /// A simple command-line wallet (key in ~/.blockula/wallet.json, mode 600)
    Wallet {
        #[command(subcommand)]
        cmd: validator_cli::WalletCmd,
    },
    /// 🏹 Hunts: bounties on GitHub issues (list, create, fund, award, cancel)
    Hunt {
        #[command(subcommand)]
        cmd: contrib_cli::HuntCmd,
    },
    /// 🪦 Proof of Contribution: claim merged PRs, vouch, sit on Séance juries, withdraw rewards
    Contrib {
        #[command(subcommand)]
        cmd: contrib_cli::ContribCmd,
    },
    /// 🏛️ Governance: propose, vote (with conviction), unlock, community distributions
    Gov {
        #[command(subcommand)]
        cmd: gov_cli::GovCmd,
    },
    /// M-of-N accounts: create, propose, approve, show
    Multisig {
        #[command(subcommand)]
        cmd: gov_cli::MultisigCmd,
    },
    /// 🪪 .boo names: show, renew, transfer, release
    Name {
        #[command(subcommand)]
        cmd: contrib_cli::NameCmd,
    },
    /// 🧩 Programs: upload, create, call and view WebAssembly programs (on a chain that has them on)
    Program {
        #[command(subcommand)]
        cmd: program_cli::ProgramCmd,
    },
    /// 👻 Ghost Mode: shield, send privately, unshield and scan (on a chain that has it on; not audited)
    Ghost {
        #[command(subcommand)]
        cmd: ghost_cli::GhostCmd,
    },
    /// 🥩 Stake: delegate to validator pools, unbond, withdraw
    Stake {
        #[command(subcommand)]
        cmd: contrib_cli::StakeCmd,
    },
    /// Become (or manage) a validator
    Validator {
        #[command(subcommand)]
        cmd: validator_cli::ValidatorCmd,
    },
    /// The genesis ceremony: an operator's entry (offline), and a reproducible genesis.json
    Genesis {
        #[command(subcommand)]
        cmd: genesis_builder::GenesisCmd,
    },
    /// Generate an ML-DSA-65 keypair
    Keygen {
        /// Address prefix to print the address with: `boo` (mainnet) or `tboo` (public testnets)
        #[arg(long, default_value = "boo")]
        prefix: String,
    },
    /// Sign or verify release checksums with the offline ML-DSA-65 release key
    Release {
        #[command(subcommand)]
        cmd: release_cli::ReleaseCmd,
    },
    /// Replay a chain's archived history (scripts/archive-chain.mjs) from genesis and check this
    /// binary reproduces it: every certificate, cited state root and, for a recorded archive,
    /// every tx's outcome and every block's state root (docs/REPLAY.md)
    Replay {
        /// The archive: a directory with meta.json, genesis.json and the sync-*.jsonl[.gz] files
        archive: PathBuf,
        /// Where to put the replay's homes (default: a temporary directory, removed on success)
        #[arg(long)]
        home: Option<PathBuf>,
        /// Stop after this height
        #[arg(long)]
        to: Option<u64>,
        /// Keep only the last N blocks on disk while replaying (long histories; skips the startup
        /// replay of a recorded archive)
        #[arg(long)]
        prune_blocks: Option<u64>,
        /// Also trust checkpoint HEIGHT:HASH[:SET_HASH[:TIMESTAMP_MS]] (repeatable), as `join
        /// --checkpoint` does: the archive must agree with it, as with those this binary embeds
        #[arg(long = "checkpoint", value_parser = checkpoints::Checkpoint::parse)]
        checkpoints: Vec<checkpoints::Checkpoint>,
    },
}

/// `blockula dev --ghost`'s `ghost_pool_cap`: 1,000,000 FANG (the parameter's default is 0, so an
/// activated pool takes no deposits until the cap is raised; a dev chain raises it in its genesis).
const DEV_GHOST_POOL_CAP: u64 = 1_000_000 * types::DROPS_PER_FANG;

/// A block time as people read it: "5 s", or "250 ms" when it isn't whole seconds.
fn fmt_block_time(ms: u64) -> String {
    if ms % 1000 == 0 { format!("{} s", ms / 1000) } else { format!("{ms} ms") }
}

fn net_opts(net: Net, http_port: Option<u16>, p2p_preset: Option<String>, ephemeral_p2p: bool) -> NetOpts {
    let client_ip = api::ClientIpPolicy {
        trusted_forwarders: net.trusted_forwarders,
        forwarder_secret: std::env::var("BLOCKULA_FORWARDER_SECRET").ok().filter(|s| s.len() >= 32),
        header: net.client_ip_header.map(|h| h.to_lowercase()),
        hops: net.client_ip_hops as usize,
    };
    let donations = net.donations.unwrap_or_else(|| match std::env::var("BLOCKULA_DONATIONS") {
        Ok(v) => wallet::Donations::parse(v.trim()).unwrap_or_else(|e| {
            eprintln!("❌ BLOCKULA_DONATIONS is {v:?}: {e}");
            std::process::exit(2);
        }),
        Err(std::env::VarError::NotPresent) => wallet::Donations::Auto,
        Err(std::env::VarError::NotUnicode(_)) => {
            eprintln!("❌ BLOCKULA_DONATIONS isn't text: set an https origin, or `off`");
            std::process::exit(2);
        }
    });
    let http = node::HttpOpts { read_rps: net.read_rps, read_burst: net.read_burst, timeout: std::time::Duration::from_secs(net.http_timeout_secs.max(1)), program_views: net.program_views, view_max_fuel: net.view_max_fuel, pulse_exclude: net.pulse_exclude, donations };
    let pruning = match (net.archive, net.prune_blocks) {
        (true, _) => node::Pruning::Archive,
        (_, Some(n)) => node::Pruning::Keep(n),
        _ => node::Pruning::Default,
    };
    NetOpts { bind: net.bind, http_bind: net.http_bind, p2p_bind: net.p2p_bind, http_port, p2p_preset, ephemeral_p2p, client_ip, peer_http: net.peer_http, force_key: net.force_key, full: net.full, pruning, http, halt_height: net.halt_height, network_halted_at: net.network_halted_at }
}

fn main() -> Result<()> {
    api::mark_process_start();
    // Outbound HTTPS uses rustls on aws-lc-rs, which offers the hybrid X25519MLKEM768 first.
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_env("BLOCKULA_LOG").unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn,blockula=info")))
        .with_writer(std::io::stderr)
        .init();
    match Cli::parse().cmd {
        Cmd::Create { args } => {
            let created = launch_cli::create(&args)?;
            if args.no_start {
                return Ok(());
            }
            println!("\n▶  Starting it. Ctrl-C stops it; the command above starts it again.\n");
            // The defaults of `blockula run`, listening where the others reach it.
            let mut net = <Net as clap::FromArgMatches>::from_arg_matches(&Net::augment_args(clap::Command::new("create")).get_matches_from(["create"]))?;
            net.bind = created.plan.bind().into();
            node::run_validator(created.home, net_opts(net, None, None, false))
        }
        Cmd::Dev { port, reset, programs, ghost, open, net } => {
            let home = blockula_dir().join("dev");
            let stale = home.join("genesis.json").exists() && (chain::Genesis::load(&home.join("genesis.json")).is_err() || node::dev_is_stale(&home));
            if reset || stale {
                if stale {
                    eprintln!("♻️  The dev chain was made by an older Blockula; starting a fresh one.");
                }
                std::fs::remove_dir_all(&home).ok();
            }
            if !home.join("genesis.json").exists() {
                // One-minute epochs: unbonding, jail, Séances and the beacon move in minutes.
                let dev = SummonOpts { epoch_blocks: 60, ..SummonOpts::new("blockula-dev", 1) };
                let dev = if programs { dev.with_programs() } else { dev };
                let params = params::ChainParams::dev_overrides(dev.block_time_ms, dev.epoch_blocks);
                let dev = SummonOpts { http_port: Some(port), contribution: Some(poc::PocTimes::dev(dev.block_time_ms)), params, ..dev };
                // After the dev parameters, which it adds the pool cap to.
                let dev = if ghost { dev.with_ghost(DEV_GHOST_POOL_CAP) } else { dev };
                Chain::summon(&home, &dev)?;
            }
            let features = chain::Genesis::load(&home.join("genesis.json"))?.features;
            let programs_on = features.iter().any(|f| f == upgrade::PROGRAMS_FEATURE);
            if programs && !programs_on {
                // A genesis is the chain's: asking for programs can't change one that's running.
                anyhow::bail!("the dev chain at {} was made without programs, and a chain's genesis can't change; start a new one with `blockula dev --programs --reset`", home.display());
            }
            let ghost_on = features.iter().any(|f| f == crate::ghost::FEATURE);
            if ghost && !ghost_on {
                anyhow::bail!("the dev chain at {} was made without Ghost Mode, and a chain's genesis can't change; start a new one with `blockula dev --ghost --reset`", home.display());
            }
            if ghost_on {
                println!("👻 Ghost Mode is on from block 1: `blockula ghost --help` shields, sends privately, unshields and scans. Ghost Mode is NOT AUDITED: use it on local test chains only, and a chain made with it now may need to be recreated after an update");
            }
            if programs_on {
                println!("🧩 Programs are on from block 1: `blockula program --help` uploads, creates, calls and views them. Programs are experimental and not yet audited: a chain made with them now may need to be recreated after an update");
            }
            // The dev validator is the one node, and its HTTP is the RPC: it serves program views
            // (`/api/program/{address}/view`) as a full node would, with no --program-views.
            let mut opts = net_opts(net, Some(port), Some("local".into()), true);
            opts.http.program_views = true;
            node::run_validator_with_browser(home, opts, open)
        }
        Cmd::Summon { chain_id, home, no_faucet, block_time_ms, validators, admins, epoch_blocks, host, min_bond, seance_blocks, claim_maturity_blocks, vesting_blocks, address_prefix, dev_durations, programs, name, description, token } => {
            let home = home.unwrap_or_else(|| blockula_dir().join(&chain_id));
            if home.join("genesis.json").exists() {
                anyhow::bail!("{} already has a chain", home.display());
            }
            let epoch_blocks = epoch_blocks.unwrap_or_else(|| chain::summon_epoch_blocks(block_time_ms));
            let opts = SummonOpts {
                chain_id: chain_id.clone(),
                faucet: !no_faucet,
                block_time_ms,
                validators,
                // A single-validator chain keeps the classic port; testnets get free ports.
                http_port: (validators == 1).then_some(7070),
                admins,
                epoch_blocks,
                min_bond: min_bond.map(|b| validator_cli::parse_fang(&b)).transpose()?,
                contribution: (seance_blocks.is_some() || claim_maturity_blocks.is_some() || vesting_blocks.is_some()).then(|| {
                    let d = poc::PocTimes::for_block_time(block_time_ms);
                    poc::PocTimes { seance_blocks: seance_blocks.unwrap_or(d.seance_blocks), claim_maturity_blocks: claim_maturity_blocks.unwrap_or(d.claim_maturity_blocks), vesting_blocks: vesting_blocks.unwrap_or(d.vesting_blocks), ..d }
                }),
                address_prefix,
                params: if dev_durations { params::ChainParams::dev_overrides(block_time_ms, epoch_blocks) } else { Default::default() },
                host: host.clone(),
                upgrades: vec![],
                features: vec![],
                token,
                brand: name.map(|name| chain::Brand { name, description: description.unwrap_or_default() }),
            };
            let opts = if programs { opts.with_programs() } else { opts };
            let homes = Chain::summon(&home, &opts)?;
            let g = chain::Genesis::load(&homes[0].join("genesis.json"))?;
            if let Some(b) = &g.brand {
                println!("🦇 {} ({})", b.name, g.token);
            }
            println!("🪦 Summoned chain `{chain_id}` with {validators} validator{} at {}", if validators == 1 { "" } else { "s" }, home.display());
            // Published at another host, a validator listens on every interface (`::` for an IPv6 one).
            let bind = match &host {
                Some(h) if h.contains(':') => " --bind ::",
                Some(_) => " --bind 0.0.0.0",
                None => "",
            };
            for (h, v) in homes.iter().zip(&g.validators) {
                println!("   blockula run --home {}{bind}    # http://{}  p2p {}", h.display(), v.http_addr, v.p2p_addr);
            }
            println!("   genesis hash: {}  (joiners can pin it with --genesis-hash)", hex::encode(consensus::genesis_block(&g).digest_bytes()));
            println!("   a block every {} · epochs: {} blocks (about {} min) · min self-bond: {} · validator admins: {}", fmt_block_time(block_time_ms), g.epoch_blocks, g.epoch_blocks.saturating_mul(block_time_ms).div_ceil(60_000), types::fmt_fang(g.chain_params()?.min_self_bond).replace(" FANG", &format!(" {}", g.token)), g.validator_admins.join(", "));
            if programs {
                println!("   programs are on from block 1 (protocol v2): `blockula program` uploads, creates, calls and views them. Full nodes serve program views; a validator serves them only with --program-views. Programs are experimental and not yet audited: a chain made with them now may need to be recreated after an update");
            }
            if dev_durations {
                let cp = g.chain_params()?;
                println!("   dev durations: unbonding {} blocks · voting {} · timelock {} · deposit {}", cp.unbonding_blocks, cp.voting_blocks, cp.timelock_blocks, types::fmt_fang(cp.proposal_deposit));
            }
            match &host {
                Some(_) => println!("   others join with: blockula join --genesis {} --home ~/.blockula/{chain_id}   (docs/CREATE.md)", chain::http_url(&g.validators[0].http_addr)),
                None => println!("   (These validators are published at 127.0.0.1, so other machines can't reach them: to run a chain with others, summon it with --host <this machine's IP or DNS name>. docs/CREATE.md)"),
            }
            Ok(())
        }
        Cmd::Run { home, port, p2p_preset, net } => {
            if home.join("validator.key").exists() {
                node::run_validator(home, net_opts(net, port, p2p_preset, false))
            } else {
                node::run_full_node(home, net_opts(net, Some(port.unwrap_or(7171)), p2p_preset, false))
            }
        }
        Cmd::Wallet { cmd } => validator_cli::wallet(cmd, &blockula_dir()),
        Cmd::Join { genesis, home, port, genesis_hash, checkpoints: pinned, allow_stale_checkpoint, net } => {
            let pins = checkpoints::Pins { genesis_hash, checkpoints: pinned, allow_stale_checkpoint };
            node::join(&genesis, &home, &pins, !net.full)?;
            node::run_full_node(home, net_opts(net, Some(port), None, false))
        }
        Cmd::Checkpoint { peers, height, genesis, json, genesis_hash } => {
            if let Some(path) = genesis {
                let g = chain::Genesis::load(&path)?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&checkpoints::genesis_checkpoint(&g))?);
                } else {
                    println!("{}", checkpoints::genesis_hash(&g));
                }
                return Ok(());
            }
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            let (g, cp) = rt.block_on(checkpoints::fetch(&peers, height, genesis_hash.as_deref()))?;
            if json {
                println!("{}", serde_json::to_string_pretty(&cp)?);
            } else {
                println!("{}", cp.to_flag());
            }
            eprintln!("`{}` #{} as {} node{} report it: check it against other sources before you trust it", g.chain_id, cp.height, peers.len(), if peers.len() == 1 { "" } else { "s" });
            Ok(())
        }
        Cmd::Status { rpc, pretty, check, max_head_age_ms } => {
            let value = validator_cli::rt()?.block_on(status_cli::read(&rpc))?;
            if pretty {
                println!("{}", serde_json::to_string_pretty(&value)?);
            } else {
                println!("{value}");
            }
            if check || max_head_age_ms.is_some() {
                status_cli::ensure_healthy(&value, max_head_age_ms)?;
            }
            Ok(())
        }
        Cmd::Validator { cmd } => validator_cli::run(cmd),
        Cmd::Genesis { cmd } => genesis_builder::run(cmd),
        Cmd::Hunt { cmd } => contrib_cli::hunt(cmd, &blockula_dir()),
        Cmd::Contrib { cmd } => contrib_cli::contrib(cmd, &blockula_dir()),
        Cmd::Release { cmd } => release_cli::run(cmd),
        Cmd::Replay { archive, home, to, prune_blocks, checkpoints } => {
            let r = replay::run(&replay::Opts { archive: archive.clone(), home, to, prune_blocks, checkpoints })?;
            println!("✓ {} replayed through block {} in {:.0} s: state root {}", archive.display(), r.height, r.secs, r.state_root);
            let [applied, failed, skipped] = r.txs();
            println!("   every block passed the checkpoints, its batch's certificate and hash links, and verify's checks that need no round or clock; {} txs: {applied} applied, {failed} failed, {skipped} skipped (not admitted)", applied + failed + skipped);
            if r.recorded > 0 {
                println!("   {} blocks match the recording: each tx's outcome, the state root, the whole record ({} failure reasons worded otherwise)", r.recorded, r.reworded);
            } else {
                println!("   no recording: each state root is checked where a later block cites it (the last few's aren't yet)");
            }
            match r.startup {
                Some(n) => println!("   Chain::open rebuilt the state from the recorded block log: {n} blocks, the same state root"),
                None if r.recorded > 0 => println!("   the startup replay (Chain::open on the recorded block log) didn't run: --prune-blocks skips it"),
                None => {}
            }
            let tags: Vec<String> = r.tags.iter().map(|(t, [a, f, s])| format!("{t}:{a}/{f}/{s}")).collect();
            println!("   txs by tag (applied/failed/skipped): {}", tags.join(" "));
            Ok(())
        }
        Cmd::Gov { cmd } => gov_cli::gov(cmd, &blockula_dir()),
        Cmd::Multisig { cmd } => gov_cli::multisig(cmd, &blockula_dir()),
        Cmd::Name { cmd } => contrib_cli::name(cmd, &blockula_dir()),
        Cmd::Program { cmd } => program_cli::program(cmd, &blockula_dir()),
        Cmd::Ghost { cmd } => ghost_cli::ghost(cmd, &blockula_dir()),
        Cmd::Stake { cmd } => contrib_cli::stake(cmd, &blockula_dir()),
        Cmd::Keygen { prefix } => {
            anyhow::ensure!(crypto::is_prefix(&prefix), "prefix must be one of {:?}", crypto::KNOWN_PREFIXES);
            let k = crypto::Keys::generate();
            let seed = k.seed_hex();
            println!("{}", *validator_cli::WalletFile { address: k.address_with(&prefix), seed: seed.as_str() }.to_json(false)?);
            Ok(())
        }
    }
}

#[cfg(test)]
mod cli_tests {
    /// clap's own checks of the whole command tree (unique argument ids, groups, defaults), which
    /// otherwise run only for a subcommand being parsed, and only in debug builds: `stake
    /// redelegate` once named a positional `from`, the id of the signer's `--from`.
    #[test]
    fn the_cli_is_well_formed() {
        use clap::CommandFactory;
        super::Cli::command().debug_assert();
    }

    /// OPERATOR-2: without --http-bind and --p2p-bind, HTTP and p2p both listen where --bind says
    /// (so today's deploys, which pass `--bind ::`, are unchanged); each flag moves one of them.
    #[test]
    fn http_and_p2p_bind_where_bind_says_unless_told_apart() {
        use clap::Parser;
        let opts = |args: &[&str]| match super::Cli::try_parse_from(["blockula"].iter().chain(args)).unwrap().cmd {
            super::Cmd::Run { net, port, p2p_preset, .. } => super::net_opts(net, port, p2p_preset, false),
            super::Cmd::Join { net, port, .. } => super::net_opts(net, Some(port), None, false),
            super::Cmd::Dev { net, port, .. } => super::net_opts(net, Some(port), Some("local".into()), true),
            _ => unreachable!(),
        };
        let ifaces = |n: crate::node::NetOpts| (n.http_iface().to_string(), n.p2p_iface().to_string());
        let same = |i: &str| (i.to_string(), i.to_string());
        assert_eq!(ifaces(opts(&["run", "--home", "h"])), same("127.0.0.1"));
        assert_eq!(ifaces(opts(&["run", "--home", "h", "--bind", "::"])), same("::"), "the Fly entrypoint's flags");
        assert_eq!(ifaces(opts(&["join", "--genesis", "g.json", "--home", "h", "--bind", "0.0.0.0"])), same("0.0.0.0"));
        assert_eq!(ifaces(opts(&["dev"])), same("127.0.0.1"));
        assert_eq!(ifaces(opts(&["run", "--home", "h", "--p2p-bind", "0.0.0.0"])), ("127.0.0.1".to_string(), "0.0.0.0".to_string()), "what `validator init` suggests");
        assert_eq!(ifaces(opts(&["run", "--home", "h", "--bind", "::", "--http-bind", "127.0.0.1"])), ("127.0.0.1".to_string(), "::".to_string()));
        assert_eq!(ifaces(opts(&["run", "--home", "h", "--http-bind", "10.0.0.2", "--p2p-bind", "::"])), ("10.0.0.2".to_string(), "::".to_string()));
        let n = opts(&["run", "--home", "h", "--http-bind", "::1", "--p2p-bind", "0.0.0.0"]);
        assert_eq!((crate::node::socket(n.http_iface(), 7070).unwrap().to_string(), crate::node::socket(n.p2p_iface(), 30300).unwrap().to_string()), ("[::1]:7070".to_string(), "0.0.0.0:30300".to_string()));
        assert!(crate::node::socket("localhost", 1).unwrap_err().to_string().contains("--http-bind"));
    }

    /// Chains people create default to 5-second blocks and about 10-minute epochs, lighter on home
    /// connections and disks (docs/CREATE.md); every one of them can still be set.
    /// `blockula create` makes a chain; `launch`, its old name, still parses to the same command
    /// but isn't listed in the help.
    #[test]
    fn create_and_its_old_name() {
        use clap::{CommandFactory, Parser};
        for name in ["create", "launch"] {
            match super::Cli::try_parse_from(["blockula", name, "--name", "Jack in the Block", "--yes"]).unwrap().cmd {
                super::Cmd::Create { args } => assert_eq!(args.name.as_deref(), Some("Jack in the Block")),
                _ => panic!("{name} isn't create"),
            }
        }
        let help = super::Cli::command().render_help().to_string();
        assert!(help.contains("create") && !help.contains("launch"), "{help}");
    }

    #[test]
    fn summoned_chains_default_to_light_blocks() {
        use clap::Parser;
        let summon = |args: &[&str]| match super::Cli::try_parse_from(["blockula", "summon", "mychain"].iter().chain(args)).unwrap().cmd {
            super::Cmd::Summon { block_time_ms, epoch_blocks, host, .. } => (block_time_ms, epoch_blocks.unwrap_or_else(|| crate::chain::summon_epoch_blocks(block_time_ms)), host),
            _ => unreachable!(),
        };
        assert_eq!(summon(&[]), (5_000, 120, None));
        assert_eq!(summon(&["--block-time-ms", "1000"]), (1_000, 600, None), "the old default, as the test scripts pin it");
        assert_eq!(summon(&["--epoch-blocks", "20", "--host", "100.64.0.7"]), (5_000, 20, Some("100.64.0.7".into())));
        assert_eq!((super::fmt_block_time(5_000), super::fmt_block_time(1_500)), ("5 s".to_string(), "1500 ms".to_string()));
    }

    /// `--programs` asks `dev` and `summon` for a chain with programs on from block 1 (WBS S6b), and
    /// `create --fast` (short durations for playgrounds) parses, and is off unless asked.
    #[test]
    fn create_fast_parses() {
        use clap::Parser;
        let fast = |extra: &[&str]| match super::Cli::try_parse_from(["blockula", "create", "--name", "Fast Test", "--yes"].iter().chain(extra)).unwrap().cmd {
            super::Cmd::Create { args } => args.fast,
            _ => unreachable!(),
        };
        assert!(fast(&["--fast"]));
        assert!(!fast(&[]));
    }

    #[test]
    fn dev_open_parses_and_is_opt_in() {
        use clap::Parser;
        for (args, expected) in [(vec!["blockula", "dev"], false), (vec!["blockula", "dev", "--open", "--port", "7171"], true)] {
            match super::Cli::try_parse_from(args).unwrap().cmd {
                super::Cmd::Dev { open, .. } => assert_eq!(open, expected),
                _ => unreachable!(),
            }
        }
    }

    /// `--program-views` and `--view-max-fuel` reach the HTTP options (the view fuel is at most what a
    /// transaction may declare, and at least 1).
    #[test]
    fn the_programs_flags_parse() {
        use clap::Parser;
        let parse = |args: &[&str]| super::Cli::try_parse_from(["blockula"].iter().chain(args));
        match parse(&["dev", "--programs"]).unwrap().cmd {
            super::Cmd::Dev { programs, reset, .. } => assert!(programs && !reset),
            _ => unreachable!(),
        }
        match parse(&["dev"]).unwrap().cmd {
            super::Cmd::Dev { programs, .. } => assert!(!programs, "off unless asked"),
            _ => unreachable!(),
        }
        match parse(&["summon", "mychain", "--programs"]).unwrap().cmd {
            super::Cmd::Summon { programs, .. } => assert!(programs),
            _ => unreachable!(),
        }
        match parse(&["summon", "mychain"]).unwrap().cmd {
            super::Cmd::Summon { programs, .. } => assert!(!programs),
            _ => unreachable!(),
        }
        let http = |args: &[&str]| match parse(args).unwrap().cmd {
            super::Cmd::Run { net, port, p2p_preset, .. } => super::net_opts(net, port, p2p_preset, false).http,
            _ => unreachable!(),
        };
        let h = http(&["run", "--home", "h"]);
        assert!(!h.program_views && h.view_max_fuel.is_none(), "a validator serves no views unless told to");
        let h = http(&["run", "--home", "h", "--program-views", "--view-max-fuel", "123456"]);
        assert!(h.program_views && h.view_max_fuel == Some(123_456));
        let max = blockula_vm::meter::MAX_TX_FUEL.to_string();
        assert!(parse(&["run", "--home", "h", "--view-max-fuel", &max]).is_ok());
        for bad in ["0", "20000001", "-1", "lots"] {
            assert!(parse(&["run", "--home", "h", "--view-max-fuel", bad]).is_err(), "--view-max-fuel {bad}");
        }
    }

    /// `dev --ghost` asks for a dev chain with Ghost Mode on from block 1 (off unless asked), and the
    /// options it summons with pass the genesis checks with the feature on and the dev pool cap,
    /// beside programs when both are asked for.
    #[test]
    fn the_ghost_flag_parses_and_summons_a_ghost_chain() {
        use clap::Parser;
        let parse = |args: &[&str]| super::Cli::try_parse_from(["blockula"].iter().chain(args));
        match parse(&["dev", "--ghost"]).unwrap().cmd {
            super::Cmd::Dev { ghost, programs, reset, .. } => assert!(ghost && !programs && !reset),
            _ => unreachable!(),
        }
        match parse(&["dev"]).unwrap().cmd {
            super::Cmd::Dev { ghost, .. } => assert!(!ghost, "off unless asked"),
            _ => unreachable!(),
        }
        assert!(parse(&["ghost", "balance", "--rpc", "http://localhost:7171"]).is_ok());
        let root = std::env::temp_dir().join(format!("blockula-devghost-{}-{}", crate::chain::now_ms(), std::process::id()));
        let opts = crate::chain::SummonOpts::new("devghost", 1).with_programs().with_ghost(super::DEV_GHOST_POOL_CAP);
        let homes = crate::chain::Chain::summon(&root, &opts).unwrap();
        let g = crate::chain::Genesis::load(&homes[0].join("genesis.json")).unwrap();
        assert_eq!(g.features, ["programs".to_string(), "ghost".to_string()]);
        let c = crate::chain::Chain::open(&homes[0]).unwrap();
        assert!(crate::upgrade::is_active(&c.state, crate::ghost::FEATURE));
        assert_eq!(c.state.chain_params.ghost_pool_cap, 1_000_000 * crate::types::DROPS_PER_FANG);
        assert!(crate::ghost::check_enabled(&c.state, 1).is_ok());
        drop(c);
        std::fs::remove_dir_all(root).ok();
    }

    /// `--donations`: an https origin or `off`; anything else stops the node before it starts.
    #[test]
    fn the_donations_flag_parses() {
        use crate::wallet::Donations;
        use clap::Parser as _;
        let parse = |args: &[&str]| super::Cli::try_parse_from([&["blockula"], args].concat());
        let set = |args: &[&str]| match parse(args).unwrap().cmd {
            super::Cmd::Run { net, .. } => net.donations,
            _ => unreachable!(),
        };
        assert_eq!(set(&["run", "--home", "h"]), None, "not set: the chain decides (wallet.rs)");
        assert_eq!(set(&["run", "--home", "h", "--donations", "off"]), Some(Donations::Off));
        assert_eq!(set(&["run", "--home", "h", "--donations", "https://give.example.org"]), Some(Donations::At("https://give.example.org".into())));
        for bad in ["https://give.example.org/x", "http://give.example.org", "https://a.example; script-src *", "https://a.example 'unsafe-inline'"] {
            assert!(parse(&["run", "--home", "h", "--donations", bad]).is_err(), "{bad}");
        }
    }

    /// `--pulse-exclude`: repeatable or comma-separated, addresses or names (stored with .boo), and
    /// nothing else; empty by default.
    #[test]
    fn the_pulse_exclude_flag_parses() {
        use clap::Parser;
        let parse = |args: &[&str]| super::Cli::try_parse_from(["blockula"].iter().chain(args));
        let bots = |args: &[&str]| match parse(args).unwrap().cmd {
            super::Cmd::Run { net, port, p2p_preset, .. } => super::net_opts(net, port, p2p_preset, false).http.pulse_exclude,
            _ => unreachable!(),
        };
        assert!(bots(&["run", "--home", "h"]).is_empty());
        let a = crate::crypto::Keys::from_seed([5; 32]).address();
        assert_eq!(bots(&["run", "--home", "h", "--pulse-exclude", "trickortreat.boo,guestbook", "--pulse-exclude", &a]), ["trickortreat.boo".to_string(), "guestbook.boo".into(), a]);
        assert!(parse(&["run", "--home", "h", "--pulse-exclude", "not a name"]).is_err());
    }

    /// D10: the tagline makes no "never dies" claim.
    #[test]
    fn the_tagline_follows_the_brand_wording() {
        use clap::CommandFactory;
        let about = super::Cli::command().get_about().map(|a| a.to_string()).unwrap_or_default();
        assert!(about.contains("post-quantum signatures (ML-DSA-65)") && !about.contains("never dies"), "{about}");
    }
}
