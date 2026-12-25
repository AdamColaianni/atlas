//! The journal as a program, for the Worker's tests (`scripts/journal-check.sh`): a folder and a key (base64) as
//! arguments, then one sealed message a line, each answered with a line. A refusal is an empty line.

use std::{io::{self, BufRead, Write}, path::Path, sync::Arc};

use atlas_android_lib::{journal::Door, seal::Seal};
use base64::{prelude::BASE64_STANDARD, Engine};

fn main() -> io::Result<()> {
    let arguments: Vec<String> = std::env::args().collect();
    let key = BASE64_STANDARD.decode(&arguments[2]).unwrap().try_into().unwrap();
    let mut door = Door::new(Path::new(&arguments[1]), Arc::new(Seal::new(&key)));
    for line in io::stdin().lock().lines() {
        println!("{}", door.ask(&line?).unwrap_or_default());
        io::stdout().flush()?;
    }
    Ok(())
}
