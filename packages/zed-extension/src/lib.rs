use serde::Deserialize;
use zed_extension_api::{
    self as zed, settings::ContextServerSettings, ContextServerConfiguration, ContextServerId,
    Project, Result,
};

const CONTEXT_SERVER_ID: &str = "zed-browser-mcp";
const DEFAULT_SERVER_ENTRYPOINT: &str =
    concat!(env!("CARGO_MANIFEST_DIR"), "/../mcp/dist/index.js");

const INSTALLATION_INSTRUCTIONS: &str = r#"# Zed Browser MCP Setup

Control Chrome/Chromium directly from Zed's Agent Panel using the **Zed Browser MCP** extension.

## 1. Load the Chrome MV3 Extension

1. Open `chrome://extensions` in Chrome or Chromium.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select `packages/extension/dist` from this repository.
4. Confirm the **Zed Browser MCP** extension loads with ID `hbhlphnojdoiahknodnpcadkmpanckmo`.

## 2. Pair Chrome with Zed

1. Open Zed's **Agent Panel** and ask the assistant to open or inspect a web page (this starts the local MCP daemon on ports `9210`–`9212`).
2. Click the **Zed Browser MCP** toolbar icon in Chrome to open the popup.
3. Verify the 6-digit pairing code shown in the popup and click **Allow**.

## 3. Optional Settings

- **`server_path`**: Override the path to `packages/mcp/dist/index.js` if running from a custom location.
- **`port`**: Pin a specific relay port (`1024`–`65535`, excluding `9009`–`9012`). Leave unset to auto-select `9210`–`9212`.
- **`extension_ids`**: Comma- or newline-separated extra 32-character Chrome extension IDs passed via `ZED_BROWSER_MCP_EXTENSION_IDS`.
"#;

const SETTINGS_SCHEMA: &str = r#"{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "server_path": {
      "type": "string",
      "description": "Optional override path to the built MCP server entrypoint (packages/mcp/dist/index.js)."
    },
    "port": {
      "type": "integer",
      "minimum": 1024,
      "maximum": 65535,
      "description": "Optional relay port (1024-65535, excluding 9009-9012). Defaults to auto-selecting 9210-9212."
    },
    "extension_ids": {
      "type": "string",
      "description": "Optional comma- or newline-separated extra Chrome extension IDs allowed to connect to the relay."
    }
  }
}"#;

#[derive(Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(default)]
struct ZedBrowserMcpSettings {
    server_path: Option<String>,
    port: Option<u16>,
    extension_ids: Option<String>,
}

struct ZedBrowserMcpExtension;

impl ZedBrowserMcpExtension {
    fn parse_settings(
        raw_settings: Option<zed::serde_json::Value>,
    ) -> Result<ZedBrowserMcpSettings> {
        match raw_settings {
            Some(value) if !value.is_null() => zed::serde_json::from_value(value)
                .map_err(|err| format!("Invalid zed-browser-mcp settings: {err}")),
            _ => Ok(ZedBrowserMcpSettings::default()),
        }
    }

    fn validate_port(port: u16) -> Result<u16> {
        if port < 1024 {
            return Err(format!(
                "Invalid port {port}: must be between 1024 and 65535."
            ));
        }
        if (9009..=9012).contains(&port) {
            return Err(format!(
                "Invalid port {port}: ports 9009-9012 are reserved and cannot be used by zed-browser-mcp."
            ));
        }
        Ok(port)
    }

    fn resolve_entrypoint(settings: &ZedBrowserMcpSettings) -> String {
        match settings.server_path.as_deref().map(str::trim) {
            Some(path) if !path.is_empty() => path.to_string(),
            _ => DEFAULT_SERVER_ENTRYPOINT.to_string(),
        }
    }

    fn build_command(
        node_binary: String,
        settings: &ZedBrowserMcpSettings,
    ) -> Result<zed::Command> {
        let mut args = vec![Self::resolve_entrypoint(settings)];

        if let Some(port) = settings.port {
            let valid_port = Self::validate_port(port)?;
            args.push("--port".to_string());
            args.push(valid_port.to_string());
        }

        let mut env = Vec::new();
        if let Some(extension_ids) = settings.extension_ids.as_deref().map(str::trim) {
            if !extension_ids.is_empty() {
                env.push((
                    "ZED_BROWSER_MCP_EXTENSION_IDS".to_string(),
                    extension_ids.to_string(),
                ));
            }
        }

        Ok(zed::Command {
            command: node_binary,
            args,
            env,
        })
    }

    fn build_configuration() -> ContextServerConfiguration {
        ContextServerConfiguration {
            installation_instructions: INSTALLATION_INSTRUCTIONS.to_string(),
            default_settings: "{}".to_string(),
            settings_schema: SETTINGS_SCHEMA.to_string(),
        }
    }
}

impl zed::Extension for ZedBrowserMcpExtension {
    fn new() -> Self {
        Self
    }

    fn context_server_command(
        &mut self,
        context_server_id: &ContextServerId,
        project: &Project,
    ) -> Result<zed::Command> {
        if context_server_id.as_ref() != CONTEXT_SERVER_ID {
            return Err(format!("Unknown context server: {context_server_id}"));
        }

        let ctx_settings = ContextServerSettings::for_project(CONTEXT_SERVER_ID, project)?;
        let parsed_settings = Self::parse_settings(ctx_settings.settings)?;
        let node_binary = zed::node_binary_path()?;

        Self::build_command(node_binary, &parsed_settings)
    }

    fn context_server_configuration(
        &mut self,
        context_server_id: &ContextServerId,
        _project: &Project,
    ) -> Result<Option<ContextServerConfiguration>> {
        if context_server_id.as_ref() != CONTEXT_SERVER_ID {
            return Ok(None);
        }

        Ok(Some(Self::build_configuration()))
    }
}

zed::register_extension!(ZedBrowserMcpExtension);

#[cfg(test)]
mod tests {
    use super::*;
    use zed_extension_api::serde_json::json;

    #[test]
    fn parses_empty_and_null_settings_to_defaults() {
        assert_eq!(
            ZedBrowserMcpExtension::parse_settings(None).unwrap(),
            ZedBrowserMcpSettings::default()
        );
        assert_eq!(
            ZedBrowserMcpExtension::parse_settings(Some(json!(null))).unwrap(),
            ZedBrowserMcpSettings::default()
        );
        assert_eq!(
            ZedBrowserMcpExtension::parse_settings(Some(json!({}))).unwrap(),
            ZedBrowserMcpSettings::default()
        );
    }

    #[test]
    fn parses_full_settings_and_rejects_wrong_types() {
        let parsed = ZedBrowserMcpExtension::parse_settings(Some(json!({
            "server_path": "/opt/mcp/index.js",
            "port": 9215,
            "extension_ids": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        })))
        .unwrap();

        assert_eq!(
            parsed,
            ZedBrowserMcpSettings {
                server_path: Some("/opt/mcp/index.js".to_string()),
                port: Some(9215),
                extension_ids: Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string()),
            }
        );

        let err = ZedBrowserMcpExtension::parse_settings(Some(json!({
            "port": "9210"
        })))
        .unwrap_err();
        assert!(err.contains("Invalid zed-browser-mcp settings"));
    }

    #[test]
    fn uses_manifest_dir_fallback_when_server_path_missing_or_blank() {
        let cmd_default = ZedBrowserMcpExtension::build_command(
            "/usr/bin/node".to_string(),
            &ZedBrowserMcpSettings::default(),
        )
        .unwrap();
        assert_eq!(cmd_default.command, "/usr/bin/node");
        assert_eq!(
            cmd_default.args,
            vec![DEFAULT_SERVER_ENTRYPOINT.to_string()]
        );
        assert!(cmd_default.args[0].ends_with("/../mcp/dist/index.js"));
        assert!(cmd_default.env.is_empty());

        let cmd_blank = ZedBrowserMcpExtension::build_command(
            "/usr/bin/node".to_string(),
            &ZedBrowserMcpSettings {
                server_path: Some("   ".to_string()),
                port: None,
                extension_ids: None,
            },
        )
        .unwrap();
        assert_eq!(cmd_blank.args, vec![DEFAULT_SERVER_ENTRYPOINT.to_string()]);
    }

    #[test]
    fn uses_trimmed_server_path_override() {
        let cmd = ZedBrowserMcpExtension::build_command(
            "/usr/local/bin/node".to_string(),
            &ZedBrowserMcpSettings {
                server_path: Some("  /custom/path/index.js  ".to_string()),
                port: None,
                extension_ids: None,
            },
        )
        .unwrap();

        assert_eq!(cmd.command, "/usr/local/bin/node");
        assert_eq!(cmd.args, vec!["/custom/path/index.js".to_string()]);
    }

    #[test]
    fn validates_port_and_appends_port_flag() {
        let cmd = ZedBrowserMcpExtension::build_command(
            "/usr/bin/node".to_string(),
            &ZedBrowserMcpSettings {
                server_path: None,
                port: Some(9210),
                extension_ids: None,
            },
        )
        .unwrap();

        assert_eq!(
            cmd.args,
            vec![
                DEFAULT_SERVER_ENTRYPOINT.to_string(),
                "--port".to_string(),
                "9210".to_string()
            ]
        );

        for reserved in 9009..=9012 {
            let err = ZedBrowserMcpExtension::build_command(
                "/usr/bin/node".to_string(),
                &ZedBrowserMcpSettings {
                    server_path: None,
                    port: Some(reserved),
                    extension_ids: None,
                },
            )
            .unwrap_err();
            assert!(err.contains("9009-9012"), "unexpected error: {err}");
        }

        for privileged in [0, 80, 443, 1023] {
            let err = ZedBrowserMcpExtension::build_command(
                "/usr/bin/node".to_string(),
                &ZedBrowserMcpSettings {
                    server_path: None,
                    port: Some(privileged),
                    extension_ids: None,
                },
            )
            .unwrap_err();
            assert!(err.contains("1024"), "unexpected error: {err}");
        }
    }

    #[test]
    fn sets_extension_ids_env_only_when_non_empty() {
        let cmd_with_ids = ZedBrowserMcpExtension::build_command(
            "/usr/bin/node".to_string(),
            &ZedBrowserMcpSettings {
                server_path: None,
                port: None,
                extension_ids: Some(
                    "  aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb  "
                        .to_string(),
                ),
            },
        )
        .unwrap();

        assert_eq!(
            cmd_with_ids.env,
            vec![(
                "ZED_BROWSER_MCP_EXTENSION_IDS".to_string(),
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string()
            )]
        );

        let cmd_blank_ids = ZedBrowserMcpExtension::build_command(
            "/usr/bin/node".to_string(),
            &ZedBrowserMcpSettings {
                server_path: None,
                port: None,
                extension_ids: Some("   ".to_string()),
            },
        )
        .unwrap();
        assert!(cmd_blank_ids.env.is_empty());
    }

    #[test]
    fn configuration_contains_valid_schema_default_settings_and_instructions() {
        let cfg = ZedBrowserMcpExtension::build_configuration();
        assert_eq!(cfg.default_settings, "{}");
        assert!(cfg
            .installation_instructions
            .contains("chrome://extensions"));
        assert!(cfg
            .installation_instructions
            .contains("packages/extension/dist"));
        assert!(cfg
            .installation_instructions
            .contains("hbhlphnojdoiahknodnpcadkmpanckmo"));
        assert!(cfg.installation_instructions.contains("Allow"));

        let schema: zed::serde_json::Value =
            zed::serde_json::from_str(&cfg.settings_schema).expect("schema should be valid JSON");
        assert!(schema["properties"]["server_path"].is_object());
        assert!(schema["properties"]["port"].is_object());
        assert!(schema["properties"]["extension_ids"].is_object());
    }
}
