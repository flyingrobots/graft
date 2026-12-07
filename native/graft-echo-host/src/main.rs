//! graft-echo-host: framed JSON Lines on stdin and stdout. Stdout carries only
//! protocol frames; diagnostics go to stderr and name outcomes only.

mod frame;
#[allow(
    clippy::all,
    dead_code,
    non_snake_case,
    unused_imports,
    unused_variables
)]
mod generated {
    #[rustfmt::skip]
    pub mod contract;
}
mod host;
mod package;
mod protocol;

use host::{Config, Host};
use std::io::{Read, Write};
use std::process::exit;
use std::sync::mpsc;
use std::thread;

enum Event {
    Input(Vec<u8>),
    InputClosed,
    #[cfg(feature = "test-hooks")]
    Control(Command),
}

#[cfg(feature = "test-hooks")]
enum Command {
    Pull(u64),
    Release(u64),
}

struct Options {
    config: Config,
    #[allow(dead_code)]
    hold_output: bool,
    #[allow(dead_code)]
    control_fd: Option<i32>,
    #[allow(dead_code)]
    corrupt_package: bool,
}

fn usage(message: &str) -> ! {
    eprintln!("graft-echo-host: {message}");
    exit(2);
}

fn parse_limit(value: Option<String>, min: usize, max: usize) -> usize {
    match value.and_then(|v| v.parse::<usize>().ok()) {
        Some(n) if (min..=max).contains(&n) => n,
        _ => usage("a limit is missing or outside the protocol maxima"),
    }
}

fn parse_args() -> Options {
    let mut options = Options {
        config: Config::default(),
        hold_output: false,
        control_fd: None,
        corrupt_package: false,
    };
    let mut args = std::env::args().skip(1);
    while let Some(flag) = args.next() {
        let limits = &mut options.config.limits;
        match flag.as_str() {
            "--indexer" => options.config.indexer = true,
            "--wal-dir" => match args.next() {
                Some(dir) if !dir.is_empty() => options.config.wal_dir = Some(dir),
                _ => usage("--wal-dir needs a directory"),
            },
            "--max-frame-bytes" => {
                limits.max_frame_bytes = parse_limit(args.next(), 1024, 16_777_216)
            }
            "--max-requests-in-flight" => {
                limits.max_requests_in_flight = parse_limit(args.next(), 1, 64)
            }
            "--max-queued-responses" => {
                limits.max_queued_responses = parse_limit(args.next(), 1, 1024)
            }
            "--max-response-bytes" => {
                limits.max_response_bytes = parse_limit(args.next(), 1024, 67_108_864)
            }
            #[cfg(feature = "test-hooks")]
            hook if hook.starts_with("--") && parse_hook(hook, &mut args, &mut options) => {}
            _ => usage("unknown argument"),
        }
    }
    options
}

#[cfg(feature = "test-hooks")]
fn parse_hook(flag: &str, args: &mut impl Iterator<Item = String>, options: &mut Options) -> bool {
    if flag == "--hold-output" {
        options.hold_output = true;
        return true;
    }
    if flag == "--fault-occurrence-write" {
        package::fail_occurrence_write(true);
        return true;
    }
    if flag == "--fault-corrupt-package" {
        options.corrupt_package = true;
        return true;
    }
    let Some(value) = args.next() else {
        usage("a flag is missing its value")
    };
    let faults = &mut options.config.faults;
    match flag {
        "--control-fd" => options.control_fd = value.parse().ok(),
        "--effects-file" => options.config.effects_file = Some(value),
        "--identity-binary" => options.config.binary = value,
        "--identity-echo-pin" => options.config.echo_pin = value,
        "--identity-package" => options.config.package = value,
        "--fault-held" => faults.held.push(value),
        "--fault-deferred" => faults.deferred.push(value),
        "--fault-indeterminate" => faults.indeterminate.push(value),
        "--fault-oversize-response" => faults.oversize_response.push(value),
        "--fault-crash" => match value.split_once(':') {
            Some((point, operation)) => faults
                .crash
                .push((point.to_string(), operation.to_string())),
            None => usage("--fault-crash needs point:operation"),
        },
        _ => return false,
    }
    true
}

fn flush(host: &mut Host) {
    let mut stdout = std::io::stdout().lock();
    for line in host.take_output() {
        if stdout.write_all(&line).is_err() {
            exit(0);
        }
    }
    if stdout.flush().is_err() {
        exit(0);
    }
    let mut stderr = std::io::stderr().lock();
    for note in std::mem::take(&mut host.diagnostics) {
        let _ = stderr.write_all(note.as_bytes());
    }
}

#[cfg(feature = "test-hooks")]
fn spawn_control(fd: i32, sender: mpsc::Sender<Event>) {
    use std::io::BufRead;
    use std::os::fd::FromRawFd;
    // SAFETY: the launcher passes a descriptor it owns for this process alone.
    let file = unsafe { std::fs::File::from_raw_fd(fd) };
    thread::spawn(move || {
        for line in std::io::BufReader::new(file).lines().map_while(Result::ok) {
            let mut parts = line.split_whitespace();
            let command = (
                parts.next(),
                parts.next().and_then(|n| n.parse::<u64>().ok()),
            );
            let event = match command {
                (Some("pull"), Some(n)) => Command::Pull(n),
                (Some("release"), Some(n)) => Command::Release(n),
                _ => continue,
            };
            if sender.send(Event::Control(event)).is_err() {
                return;
            }
        }
    });
}

fn main() {
    let mut options = parse_args();
    // Registration comes before any frame is read: a package that does not
    // verify means no host, never a degraded one.
    let storage = match &options.config.wal_dir {
        Some(dir) => package::Storage::Directory(dir.into()),
        None => package::Storage::Memory,
    };
    let registered = match package::register(options.corrupt_package_flag(), storage) {
        Ok(registered) => registered,
        Err(package::StartRefused::Package) => {
            eprintln!("graft-echo-host: package registration refused");
            exit(3);
        }
        Err(package::StartRefused::Recovery) => {
            eprintln!("graft-echo-host: WAL recovery refused");
            exit(4);
        }
    };
    if options.config.package.is_empty() {
        options.config.package = registered.identity().to_string();
    }
    let mut host = Host::new(options.config.clone(), registered);
    // The occurrence index is rebuilt before any frame is read. A history the
    // host cannot read means no host, never one that starts empty.
    if host.recover().is_err() {
        eprintln!("graft-echo-host: WAL recovery refused");
        exit(4);
    }
    let (sender, receiver) = mpsc::channel();
    let input = sender.clone();
    thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        let mut buffer = vec![0u8; 65_536];
        loop {
            match stdin.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if input.send(Event::Input(buffer[..n].to_vec())).is_err() {
                        return;
                    }
                }
            }
        }
        let _ = input.send(Event::InputClosed);
    });
    #[cfg(feature = "test-hooks")]
    if let Some(fd) = options.control_fd {
        spawn_control(fd, sender.clone());
    }
    drop(sender);

    #[cfg(feature = "test-hooks")]
    let mut consumed: u64 = 0;
    #[cfg(feature = "test-hooks")]
    let mut pending: std::collections::VecDeque<Command> = std::collections::VecDeque::new();
    for event in receiver {
        match event {
            Event::Input(bytes) => {
                host.feed(&bytes);
                #[cfg(feature = "test-hooks")]
                {
                    consumed += bytes.len() as u64;
                }
                #[cfg(feature = "test-hooks")]
                if options.hold_output {
                    run_ready(&mut host, &mut pending, consumed);
                    continue;
                }
                flush(&mut host);
            }
            Event::InputClosed => break,
            #[cfg(feature = "test-hooks")]
            Event::Control(command) => {
                pending.push_back(command);
                run_ready(&mut host, &mut pending, consumed);
            }
        }
    }
    flush(&mut host);
}

/// Runs control commands whose byte count the host has already consumed, in order.
#[cfg(feature = "test-hooks")]
fn run_ready(host: &mut Host, pending: &mut std::collections::VecDeque<Command>, consumed: u64) {
    while let Some(command) = pending.front() {
        let (Command::Pull(n) | Command::Release(n)) = command;
        if *n > consumed {
            return;
        }
        match pending.pop_front() {
            Some(Command::Pull(_)) => flush(host),
            Some(Command::Release(_)) => host.release(),
            None => return,
        }
    }
}

impl Options {
    fn corrupt_package_flag(&self) -> bool {
        #[cfg(feature = "test-hooks")]
        {
            self.corrupt_package
        }
        #[cfg(not(feature = "test-hooks"))]
        {
            false
        }
    }
}
