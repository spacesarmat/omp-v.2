//! rqbit-android-spike — OMP plan "внутренний Rust-движок"
//! (docs/superpowers/plans/2026-12-11-rust-engine-plan.md), Фаза 3:
//! spike librqbit 9.1.0 на Android (S21). ГЕЙТ ВЕТКИ.
//!
//! НЕ продуктовый код и НЕ member workspace `core/rust` (отдельный workspace,
//! DEC-3A): CI-джоб `rust` этот крейт не собирает.
//!
//! Модель работы: бинарник запускается на устройстве через adb
//! (`serve`), все проверки чек-листа Фазы 3 драйвятся с ПК по встроенному
//! HTTP API librqbit через `adb forward` + curl — каноническая процедура
//! (build/deploy/start/forward/checks/shutdown):
//! docs/knowledge/12-Development/Rqbit Android Spike Device Checks.md.
//! Бинарник намеренно тонкий: session + HTTP API,
//! без собственной логики проверок (проверки = внешние HTTP-запросы,
//! результаты фиксируются в отчёте).

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::{Context, Result, bail};
use librqbit::{
    Api, DhtSessionConfig, Session, SessionOptions, SessionPersistenceConfig,
    dht::DhtPersistenceConfig,
    http_api::{HttpApi, HttpApiOptions},
};
use librqbit_dualstack_sockets::TcpListener;

// Loopback-only by default: the built-in HTTP API has no authentication and
// permits mutations (POST /torrents, /delete, /limits). Binding 0.0.0.0 would
// expose it to the LAN (CWE-306). `adb forward tcp:18080 tcp:18080` targets
// the device loopback, so the documented workflow is unaffected.
const DEFAULT_LISTEN_ADDR: &str = "127.0.0.1:18080";

fn main() -> ExitCode {
    // RUST_LOG управляет уровнем логирования (по умолчанию info).
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("error building tokio runtime: {e}");
            return ExitCode::FAILURE;
        }
    };
    match rt.block_on(run()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            // Full chain: spike-диагностика на устройстве требует деталей.
            eprintln!("error: {e:#}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let Some(cmd) = args.next() else {
        usage();
        return Ok(());
    };
    match cmd.as_str() {
        "info" => {
            info();
            Ok(())
        }
        "serve" => serve(&mut args).await,
        other => {
            eprintln!("unknown command: {other}");
            usage();
            std::process::exit(2);
        }
    }
}

fn info() {
    println!("rqbit-android-spike (OMP Rust engine plan, Phase 3 spike)");
    println!("librqbit version: {}", librqbit::version());
    println!(
        "arch/os: {}/{}",
        std::env::consts::ARCH,
        std::env::consts::OS
    );
}

fn usage() {
    eprintln!("usage:");
    eprintln!("  rqbit-android-spike info");
    eprintln!(
        "  rqbit-android-spike serve --dir <session_dir> --downloads <downloads_dir> \
[--listen <ip:port>] [--disable-trackers] [--no-persistence]"
    );
    eprintln!();
    eprintln!("serve runs a librqbit session with the built-in HTTP API (plan Phase 3 checks):");
    eprintln!("  --dir              session state dir (persistence JSON lives here)");
    eprintln!("  --downloads        torrent download folder");
    eprintln!("  --listen           HTTP API listen address (default {DEFAULT_LISTEN_ADDR})");
    eprintln!("  --disable-trackers session-wide tracker disable (DHT-only proof)");
    eprintln!("  --no-persistence   disable JSON session persistence");
}

struct ServeArgs {
    dir: PathBuf,
    downloads: PathBuf,
    listen: SocketAddr,
    disable_trackers: bool,
    no_persistence: bool,
}

fn parse_serve_args(args: &mut impl Iterator<Item = String>) -> Result<ServeArgs> {
    let mut dir: Option<PathBuf> = None;
    let mut downloads: Option<PathBuf> = None;
    let mut listen: SocketAddr = DEFAULT_LISTEN_ADDR
        .parse()
        .context("invalid default listen address")?;
    let mut disable_trackers = false;
    let mut no_persistence = false;

    while let Some(arg) = args.next() {
        let (key, mut val) = match arg.split_once('=') {
            Some((k, v)) => (k, v.to_string()),
            None => (arg.as_str(), String::new()),
        };
        // Options that require a value may be passed as `--key value`.
        let mut next_value = |val: &mut String| -> Result<()> {
            if val.is_empty() {
                *val = args.next().context("{key} requires a value")?;
            }
            Ok(())
        };
        match key {
            "--dir" => {
                next_value(&mut val)?;
                dir = Some(val.into());
            }
            "--downloads" => {
                next_value(&mut val)?;
                downloads = Some(val.into());
            }
            "--listen" => {
                next_value(&mut val)?;
                listen = val.parse().context("--listen: invalid address")?;
            }
            "--disable-trackers" => disable_trackers = true,
            "--no-persistence" => no_persistence = true,
            other => bail!("unknown argument: {other}"),
        }
    }

    Ok(ServeArgs {
        dir: dir.context("--dir is required")?,
        downloads: downloads.context("--downloads is required")?,
        listen,
        disable_trackers,
        no_persistence,
    })
}

async fn serve(args: &mut impl Iterator<Item = String>) -> Result<()> {
    let args = parse_serve_args(args)?;

    std::fs::create_dir_all(&args.downloads)
        .with_context(|| format!("error creating downloads dir {}", args.downloads.display()))?;
    std::fs::create_dir_all(&args.dir)
        .with_context(|| format!("error creating session dir {}", args.dir.display()))?;

    let persistence = if args.no_persistence {
        None
    } else {
        let folder = args.dir.join("session-state");
        std::fs::create_dir_all(&folder)
            .with_context(|| format!("error creating persistence dir {}", folder.display()))?;
        Some(SessionPersistenceConfig::Json {
            folder: Some(folder),
        })
    };

    let sopts = SessionOptions {
        // DHT enabled with built-in bootstrap nodes + persistence —
        // checklist item "DHT bootstrap работает (не только trackers)".
        //
        // ANDROID FINDING (Phase 3): DhtSessionConfig::default() resolves the
        // routing-table path via the `directories` crate ($HOME/.cache/...);
        // in the Android runtime HOME is unset, so it resolves to "/.cache"
        // (read-only) and session init fails. An explicit config_filename
        // bypasses home-dir resolution entirely. Phase 4 implication: the FFI
        // layer must pass explicit paths (app data dir) or set HOME/XDG_*
        // before creating the session.
        dht: Some(DhtSessionConfig {
            bootstrap_addrs: None,
            port: None,
            persistence: Some(DhtPersistenceConfig {
                dump_interval: None,
                config_filename: Some(args.dir.join("dht.json")),
            }),
        }),
        // Checklist item "fastresume после рестарта (без rehash)".
        fastresume: true,
        // Checklist item "kill process -> resume": persisted torrent list is
        // restored on start, piece state via fastresume.
        persistence,
        // DHT-only proof run (peers found without trackers).
        disable_trackers: args.disable_trackers,
        ..Default::default()
    };

    let session = Session::new_with_opts(args.downloads.clone(), sopts)
        .await
        .context("error initializing librqbit session")?;
    println!(
        "session initialized: downloads={}, dir={}",
        args.downloads.display(),
        args.dir.display()
    );

    // Third arg (line_broadcast) exists with feature "tracing-subscriber-utils",
    // which http-api requires on 9.1.0 (see Cargo.toml comment).
    let api = Api::new(session.clone(), None, None);
    let http_api = HttpApi::new(api, Some(HttpApiOptions::default()));
    let listener = TcpListener::bind_tcp(args.listen, Default::default())
        .with_context(|| format!("error binding HTTP API to {}", args.listen))?;
    println!("HTTP API listening on {}", listener.bind_addr());

    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .context("error installing SIGTERM handler")?;
    let interrupt = tokio::signal::ctrl_c();

    tokio::select! {
        res = http_api.make_http_api_and_run(listener, None) => res?,
        _ = terminate.recv() => println!("SIGTERM received, stopping session"),
        _ = interrupt => println!("SIGINT received, stopping session"),
    }
    session.stop().await;
    println!("session stopped");
    Ok(())
}
