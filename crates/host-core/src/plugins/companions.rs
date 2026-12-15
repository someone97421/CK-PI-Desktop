use super::*;
use std::collections::BTreeMap;

const RELEASE: &str = "https://api.github.com/repos/someone97421/CK-PI-Desktop-plugin/releases/tags/plugins-latest";
const DOWNLOAD: &str = "https://github.com/someone97421/CK-PI-Desktop-plugin/releases/download/plugins-latest/";

#[derive(Deserialize)]
struct Release {
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    digest: Option<String>,
    size: u64,
    state: String,
    id: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Package {
    pub id: String,
    version: String,
    pub sha256: String,
    url: String,
    size: u64,
    platform: Option<String>,
    update_from: Option<String>,
}

pub(crate) fn fetch() -> Result<Vec<Package>> {
    let release: Release = serde_json::from_slice(&download_url_guarded(RELEASE, Some(RELEASE))?)?;
    let platform = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => "win-x64",
        ("macos", _) => "mac-universal",
        _ => "",
    };
    packages(release, platform)
}

fn packages(mut release: Release, platform: &str) -> Result<Vec<Package>> {
    // 对应 scripts/publish-plugins.mjs；发布时新旧附件会短暂共存。
    let pattern = regex::Regex::new(r"^([\w.-]+?)-(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:_[\w.-]+)?)$")?;
    let mut latest = BTreeMap::<String, Package>::new();
    release.assets.sort_by_key(|asset| asset.id);
    for asset in release.assets {
        if asset.state != "uploaded" || !asset.name.ends_with(".piplug") {
            continue;
        }
        let Some(hash) = asset.digest.as_deref().and_then(|d| d.strip_prefix("sha256:")) else {
            continue;
        };
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let Some(stem) = asset.name.strip_suffix(&format!("-{}.piplug", &hash[..16])) else {
            continue;
        };
        let target = ["win-x64", "mac-universal"].into_iter().find(|p| stem.ends_with(&format!("-{p}")));
        if target.is_some_and(|p| p != platform) {
            continue;
        }
        let base = target.map_or(stem, |p| &stem[..stem.len() - p.len() - 1]);
        let Some(parts) = pattern.captures(base) else { continue };
        let id = parts[1].to_string();
        // 下一批发布清理旧附件前，已下架插件也不再出现在面板中。
        if matches!(id.as_str(), "local.file-review" | "local.zcode-pool") {
            continue;
        }
        let version = parts[2].replacen('_', "+", 1);
        if latest.get(&id).is_some_and(|prev| compare_plugin_versions(&prev.version, &version).is_gt()) {
            continue;
        }
        latest.insert(id.clone(), Package {
            id,
            version,
            sha256: hash.to_owned(),
            url: format!("{DOWNLOAD}{}", asset.name),
            size: asset.size,
            platform: target.map(str::to_owned),
            update_from: None,
        });
    }
    if latest.is_empty() {
        bail!("PLUGIN_INVALID: no compatible packages in plugins-latest");
    }
    Ok(latest.into_values().collect())
}

pub(crate) struct Prepared {
    package: Package,
    file: tempfile::NamedTempFile,
    manifest: PluginManifest,
}

impl Package {
    pub(crate) fn prepare(self, observer: &mut dyn InstallObserver) -> Result<Prepared> {
        let mut report = DownloadReport::new(observer, &self.id, &self.version);
        report.mirror(Some("GitHub"), 1, 1);
        report.phase(InstallPhase::Download);
        let bytes = install::download_url_observed(&self.url, Some(RELEASE), self.size, &mut report)?;
        report.check_stopped()?;
        report.phase(InstallPhase::Verify);
        if sha256_hex(&bytes) != self.sha256 {
            bail!("PLUGIN_INTEGRITY: checksum mismatch");
        }
        let dir = tempfile::tempdir()?;
        extract_zip_bytes(&bytes, dir.path())?;
        let manifest = PluginManager::read_manifest(&find_plugin_root(dir.path())?)?;
        if manifest.id != self.id || manifest.version != self.version {
            bail!("PLUGIN_INTEGRITY: release and manifest disagree");
        }
        let mut file = tempfile::NamedTempFile::new()?;
        file.write_all(&bytes)?;
        Ok(Prepared { package: self, file, manifest })
    }
}

impl PluginManager {
    pub(crate) fn companion_list(&mut self) -> Value {
        for package in &mut self.companions {
            package.update_from = self.runtime.iter().find(|p| p.id == package.id)
                .filter(|p| compare_plugin_versions(&package.version, &p.version).is_gt())
                .map(|p| p.version.clone());
        }
        json!({ "packages": self.companions })
    }

    pub(crate) fn review_companion(&mut self, prepared: Prepared) -> Value {
        let review_id = uuid::Uuid::new_v4().to_string();
        let result = json!({
            "reviewId": review_id,
            "name": prepared.manifest.name,
            "permissions": prepared.manifest.permissions,
        });
        self.prepared_companions.insert(review_id, prepared);
        result
    }

    pub(crate) fn install_companion(
        &mut self,
        id: &str,
        review_id: &str,
        granted: &[String],
    ) -> Result<InstallResult> {
        let ready = self.prepared_companions.remove(review_id)
            .filter(|p| p.package.id == id)
            .context("PLUGIN_INVALID: companion review expired")?;
        let hash = ready.package.sha256;
        if ready.manifest.permissions.iter().any(|p| !granted.contains(p)) {
            bail!("PLUGIN_PERMISSION_DENIED: missing companion permission");
        }
        let path = ready.file.path().to_string_lossy().into_owned();
        let options = InstallOptions {
            source: "installed".into(),
            enable: self.get(id).is_none_or(|p| p.enabled),
            marketplace: Some(PluginMarketplaceMeta {
                provider_id: "ck-companions".into(),
                publisher_id: Some("someone97421".into()),
                shasum: Some(hash.clone()),
                trust: None,
                provenance: None,
            }),
            expected_shasum: Some(hash),
            auto_update: false,
            granted_permissions: Some(ready.manifest.permissions),
        };
        self.install_from_package(&path, options)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_selects_current_platform_and_latest_active_packages() {
        let release = || Release {
            assets: [
                "cn.star.computer-use-0.5.0-win-x64",
                "cn.star.computer-use-0.5.0-mac-universal",
                "local.canvas-bridge-0.1.10",
                "local.canvas-bridge-0.1.9",
                "pi.terminal-0.1.7-ck.2",
                "local.file-review-0.2.0",
                "local.zcode-pool-0.2.0",
            ]
            .iter()
            .enumerate()
            .map(|(i, stem)| Asset {
                id: i as u64,
                name: format!("{stem}-0123456789abcdef.piplug"),
                digest: Some(format!("sha256:{}", "0123456789abcdef".repeat(4))),
                state: "uploaded".into(),
                size: 100,
            })
            .collect(),
        };
        for platform in ["win-x64", "mac-universal"] {
            let items = packages(release(), platform).unwrap();
            assert_eq!(items.len(), 3);
            assert_eq!(items[0].platform.as_deref(), Some(platform));
            assert_eq!(items[1].version, "0.1.10");
            assert_eq!(items[2].version, "0.1.7-ck.2");
            assert!(items[2].url.ends_with("/pi.terminal-0.1.7-ck.2-0123456789abcdef.piplug"));
        }
        assert_eq!(packages(release(), "").unwrap().len(), 2);
    }
}
