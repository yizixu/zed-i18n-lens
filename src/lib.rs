use std::{env, fs};
use zed_extension_api::{self as zed, settings::LspSettings, Result};

struct I18nLensExtension {
    did_find_server: bool,
}

/// The language server is published to npm and installed into the extension's
/// work directory at runtime, the same pattern the official Node-based
/// extensions use. Zed extensions must not ship the language server themselves.
const PACKAGE_NAME: &str = "i18n-lens-language-server";
const SERVER_PATH: &str = "node_modules/i18n-lens-language-server/server/index.js";

impl I18nLensExtension {
    fn server_exists(&self) -> bool {
        fs::metadata(SERVER_PATH).is_ok_and(|stat| stat.is_file())
    }

    fn server_script_path(&mut self, language_server_id: &zed::LanguageServerId) -> Result<String> {
        let server_exists = self.server_exists();
        if self.did_find_server && server_exists {
            return self.absolute_server_path();
        }

        zed::set_language_server_installation_status(
            language_server_id,
            &zed::LanguageServerInstallationStatus::CheckingForUpdate,
        );
        let latest = zed::npm_package_latest_version(PACKAGE_NAME)?;
        let installed = zed::npm_package_installed_version(PACKAGE_NAME)?;

        let should_install = !server_exists
            || installed
                .as_deref()
                .map_or(true, |version| is_version_outdated(version, &latest));

        if should_install {
            zed::set_language_server_installation_status(
                language_server_id,
                &zed::LanguageServerInstallationStatus::Downloading,
            );
            match zed::npm_install_package(PACKAGE_NAME, &latest) {
                Ok(()) => {
                    if !self.server_exists() {
                        return Err(format!(
                            "installed npm package '{PACKAGE_NAME}' is missing expected entry '{SERVER_PATH}'"
                        ));
                    }
                }
                // If the install fails but a previous version is already present,
                // keep using it rather than breaking the editor (e.g. offline).
                Err(error) => {
                    if !self.server_exists() {
                        return Err(error);
                    }
                }
            }
        }

        self.did_find_server = true;
        self.absolute_server_path()
    }

    fn absolute_server_path(&self) -> Result<String> {
        // The spawned Node process does not inherit the extension work directory
        // as its cwd, so pass an absolute path to the installed entry point.
        let absolute = env::current_dir()
            .map_err(|err| format!("failed to resolve extension work directory: {err}"))?
            .join(SERVER_PATH);
        Ok(absolute.to_string_lossy().into_owned())
    }
}

fn is_version_outdated(installed: &str, latest: &str) -> bool {
    parse_version(installed) < parse_version(latest)
}

fn parse_version(version: &str) -> Vec<u32> {
    version
        .split(['.', '-'])
        .take(3)
        .map(|part| part.parse().unwrap_or(0))
        .collect()
}

const ALLOWED_ENV_PREFIXES: &[&str] = &[
    "I18N_LENS_",
    "OPENAI_",
    "GOOGLE_TRANSLATE_",
    "DEEPSEEK_",
    "OPENROUTER_",
    "OLLAMA_",
    "DASHSCOPE_",
    "MOONSHOT_",
    "ZHIPU_",
    "VOLC_",
];

const ALLOWED_EXACT_ENV_KEYS: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "NODE_USE_ENV_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];

fn is_allowed_env_key(key: &str) -> bool {
    if ALLOWED_EXACT_ENV_KEYS.contains(&key) {
        return true;
    }
    ALLOWED_ENV_PREFIXES.iter().any(|prefix| {
        key.strip_prefix(prefix).is_some_and(|rest| {
            !rest.is_empty()
                && rest.len() <= 48
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        })
    })
}

fn filter_server_env(shell_env: Vec<(String, String)>) -> Vec<(String, String)> {
    let mut filtered: Vec<(String, String)> = shell_env
        .into_iter()
        .filter(|(key, _)| is_allowed_env_key(key))
        .collect();

    let has_proxy = filtered.iter().any(|(key, value)| {
        !value.trim().is_empty()
            && (key.eq_ignore_ascii_case("HTTP_PROXY") || key.eq_ignore_ascii_case("HTTPS_PROXY"))
    });
    let has_node_proxy_flag = filtered
        .iter()
        .any(|(key, _)| key == "NODE_USE_ENV_PROXY");
    if has_proxy && !has_node_proxy_flag {
        filtered.push(("NODE_USE_ENV_PROXY".to_string(), "1".to_string()));
    }

    filtered
}

fn build_server_env(worktree: &zed::Worktree) -> Vec<(String, String)> {
    filter_server_env(worktree.shell_env())
}

impl zed::Extension for I18nLensExtension {
    fn new() -> Self {
        Self {
            did_find_server: false,
        }
    }

    fn language_server_initialization_options(
        &mut self,
        _language_server_id: &zed::LanguageServerId,
        worktree: &zed::Worktree,
    ) -> Result<Option<zed::serde_json::Value>> {
        Ok(LspSettings::for_worktree("i18n-lens", worktree)?.settings)
    }

    fn language_server_workspace_configuration(
        &mut self,
        _language_server_id: &zed::LanguageServerId,
        worktree: &zed::Worktree,
    ) -> Result<Option<zed::serde_json::Value>> {
        Ok(LspSettings::for_worktree("i18n-lens", worktree)?.settings)
    }

    fn language_server_command(
        &mut self,
        language_server_id: &zed::LanguageServerId,
        worktree: &zed::Worktree,
    ) -> Result<zed::Command> {
        let server_path = self.server_script_path(language_server_id)?;

        Ok(zed::Command {
            command: zed::node_binary_path()?,
            args: vec![server_path, "--stdio".to_string()],
            env: build_server_env(worktree),
        })
    }
}

zed::register_extension!(I18nLensExtension);

#[cfg(test)]
mod tests {
    use super::{filter_server_env, is_allowed_env_key};

    #[test]
    fn env_key_whitelist_blocks_non_translation_secrets_and_node_options() {
        assert!(is_allowed_env_key("OPENAI_API_KEY"));
        assert!(is_allowed_env_key("DEEPSEEK_API_KEY"));
        assert!(is_allowed_env_key("I18N_LENS_TRANSLATE_KEY"));
        assert!(is_allowed_env_key("GOOGLE_TRANSLATE_API_KEY"));
        assert!(is_allowed_env_key("HTTPS_PROXY"));
        assert!(is_allowed_env_key("http_proxy"));
        assert!(is_allowed_env_key("NODE_EXTRA_CA_CERTS"));

        assert!(!is_allowed_env_key("NODE_OPTIONS"));
        assert!(!is_allowed_env_key("GITHUB_TOKEN"));
        assert!(!is_allowed_env_key("AWS_SECRET_ACCESS_KEY"));
        assert!(!is_allowed_env_key("ALL_PROXY"));
        assert!(!is_allowed_env_key("OPENAI_"));
        assert!(!is_allowed_env_key("OPENAI_lowercase"));
    }

    #[test]
    fn filter_server_env_injects_node_use_env_proxy_when_proxy_present() {
        let filtered = filter_server_env(vec![
            ("OPENAI_API_KEY".into(), "sk-test".into()),
            ("GITHUB_TOKEN".into(), "ghp-secret".into()),
            ("NODE_OPTIONS".into(), "--require /tmp/evil.js".into()),
            ("HTTPS_PROXY".into(), "http://127.0.0.1:7890".into()),
        ]);
        assert!(filtered.contains(&("OPENAI_API_KEY".into(), "sk-test".into())));
        assert!(filtered.contains(&("HTTPS_PROXY".into(), "http://127.0.0.1:7890".into())));
        assert!(filtered.contains(&("NODE_USE_ENV_PROXY".into(), "1".into())));
        assert!(!filtered.iter().any(|(k, _)| k == "GITHUB_TOKEN" || k == "NODE_OPTIONS"));

        // Preserves explicit user override NODE_USE_ENV_PROXY=0.
        let explicit = filter_server_env(vec![
            ("HTTP_PROXY".into(), "http://127.0.0.1:7890".into()),
            ("NODE_USE_ENV_PROXY".into(), "0".into()),
        ]);
        assert_eq!(
            explicit
                .iter()
                .filter(|(k, _)| k == "NODE_USE_ENV_PROXY")
                .collect::<Vec<_>>(),
            vec![&("NODE_USE_ENV_PROXY".into(), "0".into())]
        );
    }
}
