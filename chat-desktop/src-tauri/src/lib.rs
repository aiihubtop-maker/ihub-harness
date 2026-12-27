// Tauri 2 桌面壳：系统托盘 + 全局快捷键 + 系统通知 + 主窗口。
//
// 窗口关闭一律「关闭到托盘」（隐藏窗口），真正退出走托盘菜单；
// 全局快捷键 Ctrl+Shift+I 显示/隐藏主窗口；托盘菜单可新建会话。
mod local_tools;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const MAIN_WINDOW: &str = "main";
/// 与前端 src/desktop/host.ts 的 HOST_EVENT_NEW_CHAT 保持一致。
const EVENT_NEW_CHAT: &str = "desktop://new-chat";

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

fn toggle_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
        match win.is_visible() {
            Ok(true) => {
                let _ = win.hide();
            }
            _ => show_main_window(app),
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 必须第一个注册：第二次启动时不再创建新进程，直接唤出已有窗口
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main_window(app);
        }))
        .invoke_handler(tauri::generate_handler![
            local_tools::local_settings,
            local_tools::local_execute,
            local_tools::local_registry,
            local_tools::local_access_state,
            local_tools::local_access_mode,
            local_tools::local_pick_path,
            local_tools::mcp::mcp_list_servers,
            local_tools::mcp::mcp_save_server,
            local_tools::mcp::mcp_refresh_server,
            local_tools::mcp::mcp_delete_server,
            local_tools::mcp::mcp_set_tool_risk,
            local_tools::mcp::stdio_store::mcp_list_stdio_binaries,
            local_tools::mcp::stdio_store::mcp_import_stdio_binary,
            local_tools::mcp::stdio_store::mcp_delete_stdio_binary,
            local_tools::custom_tools::custom_tool_list,
            local_tools::custom_tools::custom_tool_save,
            local_tools::custom_tools::custom_tool_delete,
            local_tools::custom_tools::custom_tool_import_binary,
            local_tools::custom_tools::custom_tool_delete_binary,
            local_tools::browser::browser_nav_open,
            local_tools::browser::browser_set_bounds,
            local_tools::browser::browser_go_back,
            local_tools::browser::browser_go_forward,
            local_tools::browser::browser_reload,
            local_tools::browser::browser_panel_close
        ])
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        toggle_main_window(app);
                    }
                })
                .build(),
        )
        .setup(|app| {
            local_tools::init();
            local_tools::set_app_handle(app.handle().clone());
            let toggle = MenuItem::with_id(app, "toggle", "显示/隐藏窗口", true, None::<&str>)?;
            let new_chat = MenuItem::with_id(app, "new_chat", "新建会话", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&toggle, &new_chat, &PredefinedMenuItem::separator(app)?, &quit],
            )?;

            let mut tray = TrayIconBuilder::new()
                .tooltip("ihub-agents")
                .menu(&menu)
                // 左键单击切换窗口，右键弹出菜单
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "toggle" => toggle_main_window(app),
                    "new_chat" => {
                        show_main_window(app);
                        let _ = app.emit(EVENT_NEW_CHAT, ());
                    }
                    "quit" => {local_tools::cleanup();app.exit(0)},
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                });
            // Tauri 的托盘构建器不会回退到默认窗口图标，不显式设置时托盘项没有图像
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            // 全局快捷键：Ctrl+Shift+I 显示/隐藏主窗口
            // 快捷键是系统级独占资源：另一个实例（或托盘里的旧进程）已注册时注册会失败。
            // 此时只降级为「没有快捷键」，不能让整个应用启动失败。
            let shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyI);
            if let Err(err) = app.global_shortcut().register(shortcut) {
                eprintln!("全局快捷键 Ctrl+Shift+I 注册失败（可能已被其他实例占用）：{err}");
            }

            // macOS 保留系统原生标题栏，前端据此不渲染自绘标题栏
            #[cfg(target_os = "macos")]
            if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
                let _ = win.set_decorations(true);
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // 关闭到托盘：窗口隐藏但应用常驻，退出走托盘菜单
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
