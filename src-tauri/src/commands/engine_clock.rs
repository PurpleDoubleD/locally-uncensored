//! GH #257: chat templates that write today's date into the prompt.
//!
//! gpt-oss, Mistral Small, Granite, Apertus and others call `strftime_now` in
//! the template inside the GGUF. llama.cpp runs that on every request, so the
//! model read the date in a plain chat too, whatever "Share date and time with
//! the model" said. A request can overwrite a template VARIABLE
//! (`date_string`, Llama 3), but not a function, and llama-server takes no
//! template per request. So the engine starts such a model with its own
//! template plus one line in front: with `lu_no_clock` in the request's
//! `chat_template_kwargs` (src/lib/clock-share.ts) the clock function answers
//! nothing, without it the prompt is byte for byte the one from before. The
//! switch therefore works from the next message, without a restart.

use std::path::Path;

/// The line in front of the model's own template.
const NO_CLOCK_HEAD: &str =
    "{%- if lu_no_clock is defined and lu_no_clock %}{%- macro strftime_now(format) %}{%- endmacro %}{%- endif %}";

/// The template to start with, or `None` when the model's own reads no clock.
fn with_clock_switch(template: &str) -> Option<String> {
    template.contains("strftime_now").then(|| format!("{NO_CLOCK_HEAD}{template}"))
}

/// The file for `--chat-template-file`, written for this start, or `None` when
/// the model needs none. One file next to the KV slots, overwritten by the
/// next model that needs one: the engine reads it once, while it starts.
pub(crate) fn template_arg(model_path: &str) -> Option<String> {
    let text = with_clock_switch(&super::gguf::chat_template(model_path)?)?;
    let dir = super::engine::builtin_models_dir().ok()?.parent()?.join("engine-template");
    write_template(&dir, &text)
}

fn write_template(dir: &Path, text: &str) -> Option<String> {
    let file = dir.join("chat-template.jinja");
    let written = std::fs::create_dir_all(dir).and_then(|()| std::fs::write(&file, text));
    if let Err(e) = written {
        tracing::warn!(target: "engine", error = %e, "the chat template file could not be written, the model's own is used");
        return None;
    }
    // llama.cpp opens the file through the ANSI code page on Windows, as it
    // does the slot folder (GH #190).
    let dir = super::engine::ascii_folder_arg(dir)?;
    Some(Path::new(&dir).join("chat-template.jinja").to_string_lossy().into_owned())
}

/// Did the start fail because of the template file?
pub(crate) fn template_refused(stderr: &str) -> bool {
    stderr.contains("chat template is not supported") || stderr.contains("chat-template.jinja")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_template_that_reads_the_clock_gets_the_switch() {
        assert_eq!(with_clock_switch("{{ messages }}{{ date_string }}"), None);
        let own = "\nCurrent date: {{ strftime_now(\"%Y-%m-%d\") }}";
        let text = with_clock_switch(own).expect("a template with a clock");
        assert!(text.starts_with(NO_CLOCK_HEAD) && text.ends_with(own), "the model's own template follows unchanged");
        assert!(NO_CLOCK_HEAD.contains("lu_no_clock") && NO_CLOCK_HEAD.contains("macro strftime_now("));
        let ts = include_str!("../../../src/lib/clock-share.ts");
        assert!(ts.contains("lu_no_clock: true"), "the request sends the name the template reads");
    }

    #[test]
    fn the_file_holds_the_template_and_a_refusal_is_recognised() {
        let dir = tempfile::tempdir().unwrap();
        let file = write_template(&dir.path().join("engine-template"), "abc").expect("written");
        assert_eq!(std::fs::read_to_string(file).unwrap(), "abc");
        assert!(template_refused("error: the supplied chat template is not supported: {%- if"));
        assert!(!template_refused("cudaMalloc failed: out of memory"));
    }

    #[test]
    fn the_engine_start_uses_it_and_falls_back_to_the_models_own() {
        let src = include_str!("engine.rs");
        let body = &src[src.find("\nfn spawn_engine_attempt(\n").expect("spawn_engine_attempt")..];
        let body = &body[..body.find("\n}\n").expect("end")];
        assert!(body.contains("engine_clock::template_arg(model_path)"));
        assert!(body.contains("engine_clock::template_refused(&f.stderr)"));
        assert_eq!(body.matches("spawn_engine_process(").count(), 2, "every start goes through the closure");
    }
}
