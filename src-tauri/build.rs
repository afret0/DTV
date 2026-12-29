use std::fs;
use std::io::Result;

fn main() -> Result<()> {
    let out_path = "src/platforms/douyin/danmu/gen";

    // Ensure the output directory exists
    fs::create_dir_all(out_path)?;

    prost_build::Config::new()
        .out_dir(out_path) // Specify the output directory within the project
        .compile_protos(
            &["src/platforms/douyin/danmu/douyin.proto"], // Corrected path
            &["src/platforms/douyin/danmu/"], // Kept include path, ensure it's correct for any imports in douyin.proto
        )
        .expect("Failed to compile danmu protos");

    tauri_build::try_build(
        tauri_build::Attributes::new().plugin(
            "update-install",
            tauri_build::InlinedPlugin::new()
                .commands(&["install_apk"])
                .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands),
        ),
    )
    .expect("failed to run tauri build");

    Ok(())
}
