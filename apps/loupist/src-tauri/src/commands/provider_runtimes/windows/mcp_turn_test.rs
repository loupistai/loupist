use super::super::acp::{Acp, AcpEvent, AcpMessage, AcpPromptBlock, AcpStopReason};
use super::*;
use crate::mcp_bridge::{tests::fixture_handle, windows_unix_socket::grant, McpToolEvent};
use tokio::io::{AsyncBufReadExt, BufReader};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires installed signed agy and compiled synthetic_gemini.rs fixture"]
async fn antigravity_synthetic_mcp_turn() -> io::Result<()> {
    let base = tempfile::tempdir()?;
    let name = format!("Loupist.Check.{}", uuid::Uuid::new_v4().simple());
    let package = Package::open(&name, true)?;
    let user = crate::broker::current_user_sid_string()?;
    let sid = package.sid_text()?;
    let home = base.path().join("home");
    let workspace = base.path().join("work");
    for p in [&home, &workspace] {
        std::fs::create_dir(p)?;
        permissions(p, &user, &sid, "0x1301bf")?;
    }
    for p in ["roaming", "local", "tmp"] {
        std::fs::create_dir(home.join(p))?;
    }
    let profile = base.path().join("vendor");
    prepare_profile(&profile, false, &user, &sid)?;
    let agy = base.path().join("client.exe");
    stage_agy(
        &PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap()).join("agy/bin/agy.exe"),
        &agy,
    )?;
    permissions(&agy, &user, &sid, "GRGX")?;
    let _pin = pin_verified_agy(&agy)?;
    let model = base.path().join("model.exe");
    std::fs::copy(
        std::env::var_os("LOUPIST_TEST_GEMINI_SERVER")
            .ok_or_else(|| io::Error::other("missing synthetic fixture executable"))?,
        &model,
    )?;
    permissions(&model, &user, &sid, "GRGX")?;
    let mut bridge = fixture_handle(&workspace).await?;
    grant(&bridge.socket_path, &user, &sid)?;
    let mut server = launch(
        Package::open(&name, false)?,
        &model,
        &workspace,
        &home,
        &profile,
        true,
        false,
        None,
    )?;
    let (reader, _writer) = server.pipes()?;
    let mut lines = BufReader::new(reader).lines();
    let mut client = None;
    let turn = async {
        let port = lines
            .next_line()
            .await?
            .ok_or_else(control::invalid)?
            .parse()
            .map_err(io::Error::other)?;
        client = Some(launch(
            Package::open(&name, false)?,
            &agy,
            &workspace,
            &home,
            &profile,
            true,
            false,
            Some(port),
        )?);
        let (reader, writer) = client.as_mut().unwrap().pipes()?;
        let mut acp = Acp::new(BufReader::new(reader), writer);
        acp.initialize().await?;
        acp.authenticate_fixture().await?;
        let models = acp.start(&workspace, None, Some(&bridge)).await?;
        acp.configure_fixture(models).await?;
        let id = acp
            .send_prompt_blocks(&[AcpPromptBlock::Text("Run the synthetic search.".into())])
            .await?;
        let mut reply = String::new();
        loop {
            match acp.read_next_prompt_message(id).await? {
                AcpMessage::Event(AcpEvent::TextDelta(delta)) => reply.push_str(&delta),
                AcpMessage::Completed(reason) => {
                    assert_eq!(reason, AcpStopReason::EndTurn);
                    break;
                }
                _ => {}
            }
        }
        assert_eq!(reply.trim(), "fixture complete");
        let Some(McpToolEvent::Started { name, call_id, .. }) = bridge.tool_events.recv().await
        else {
            return Err(control::invalid());
        };
        assert_eq!(name, "web_search");
        let Some(McpToolEvent::Finished {
            call_id: finished,
            failed: false,
            ..
        }) = bridge.tool_events.recv().await
        else {
            return Err(control::invalid());
        };
        assert_eq!(finished, call_id);
        Ok::<(), io::Error>(())
    };
    let result = tokio::time::timeout(Duration::from_secs(90), turn).await;
    if let Some(mut client) = client {
        client.close(true).await?;
    }
    server.close(true).await?;
    bridge.shutdown().await;
    result?
}
