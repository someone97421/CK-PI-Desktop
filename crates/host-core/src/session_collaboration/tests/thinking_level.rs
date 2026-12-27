use super::*;

#[test]
fn spawn_applies_only_supported_explicit_thinking_levels_and_reports_effective_state() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = sessions::create_session_with_options(
        &db,
        sessions::SessionCreateOptions {
            temporary_workspace_path: Some(dir.path().to_string_lossy().into_owned()),
            thinking_level: Some("high".into()),
            ..Default::default()
        },
    )
    .unwrap();
    db.conn().execute(
        "INSERT INTO providers(id,name,created_at,updated_at,default_model_id,config_json)
         VALUES(?1,?2,?3,?3,?4,?5)",
        params!["thinking-provider", "Thinking Provider", now_ms(), "reasoning-model",
            r#"{"models":[{"id":"reasoning-model","thinkingLevels":["off","low","high"],"defaultThinkingLevel":"low"},{"id":"plain-model","thinkingLevels":["off"]}]}"#],
    ).unwrap();

    let request = |key, model| {
        json!({
            "sourceSessionId":parent.id,"pluginId":"pi.session-orchestrator",
            "providerId":"thinking-provider","modelId":model,
            "content":"Review","idempotencyKey":key,
        })
    };
    let mut explicit = request("explicit-high", "reasoning-model");
    explicit["thinkingLevel"] = json!("high");
    let spawned = spawn(&db, &explicit).unwrap();
    let worker = spawned["sessionId"].as_str().unwrap();
    assert_eq!(spawned["modelKey"], "thinking-provider/reasoning-model");
    assert_eq!(spawned["thinkingLevel"], "high");
    let worker_summary = sessions::get_session_with_options(&db, worker, Default::default())
        .unwrap()
        .unwrap()
        .summary;
    assert_eq!(worker_summary.thinking_level, "high");
    assert_eq!(
        worker_summary.temporary_workspace_path,
        parent.temporary_workspace_path
    );
    assert_eq!(
        handle(
            &db,
            "session.collaboration.status",
            &json!({"sessionId":worker})
        )
        .unwrap()["thinkingLevel"],
        "high"
    );
    assert_eq!(spawn(&db, &explicit).unwrap()["sessionId"], worker);

    let mut retry = explicit.clone();
    retry["thinkingLevel"] = json!("low");
    assert!(spawn(&db, &retry)
        .unwrap_err()
        .to_string()
        .starts_with("IDEMPOTENCY_CONFLICT"));
    retry["thinkingLevel"] = json!("high");
    retry["modelId"] = json!("plain-model");
    assert!(spawn(&db, &retry)
        .unwrap_err()
        .to_string()
        .starts_with("IDEMPOTENCY_CONFLICT"));

    let mut rejected = request("rejected", "reasoning-model");
    rejected["thinkingLevel"] = json!("invalid");
    assert!(spawn(&db, &rejected)
        .unwrap_err()
        .to_string()
        .starts_with("INVALID_ARGUMENT"));

    let mut unsupported = request("unsupported", "plain-model");
    unsupported["thinkingLevel"] = json!("low");
    let omitted = spawn(&db, &unsupported).unwrap();
    assert_eq!(omitted["thinkingLevel"], "omit");
    assert_eq!(spawn(&db, &unsupported).unwrap()["sessionId"], omitted["sessionId"]);
    unsupported["thinkingLevel"] = json!("omit");
    assert_eq!(spawn(&db, &unsupported).unwrap()["sessionId"], omitted["sessionId"]);

    let mut off = request("plain-off", "plain-model");
    off["thinkingLevel"] = json!("off");
    assert_eq!(spawn(&db, &off).unwrap()["thinkingLevel"], "off");
    let defaulted = spawn(&db, &request("default-level", "reasoning-model")).unwrap();
    assert_eq!(defaulted["thinkingLevel"], "omit");

    db.conn().execute(
        "INSERT INTO providers(id,name,created_at,updated_at,owner_plugin_id,config_json)
         VALUES('dynamic','Dynamic',?1,?1,'plugin.test','{}')",
        params![now_ms()],
    ).unwrap();
    db.conn().execute(
        "INSERT INTO models(provider_id,model_id,display_name,source,capabilities_json,updated_at)
         VALUES('dynamic','discovered','Discovered','discovered','[]',?1)",
        params![now_ms()],
    ).unwrap();
    assert_eq!(resolve_spawn_thinking_level(&db, "dynamic", "discovered", "off").unwrap(), "omit");
    assert!(resolve_spawn_thinking_level(&db, "dynamic", "unknown", "off")
        .unwrap_err().to_string().starts_with("MODEL_NOT_CONFIGURED"));
}
