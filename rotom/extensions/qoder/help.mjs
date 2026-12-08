// One code -> user-facing explanation table. The provider-message notice path in
// session-policy.mjs and the error `/login` shows when a browser login fails both
// read it, so a code the user can see always carries the same next step. Every
// error still starts with `Qoder: <code>`; the explanation only follows it.
export const CODE_HELP = {
  catalog_refresh_required: 'Qoder 模型目录尚未就绪。请运行 /qoder-models 刷新后再发送；本次未发送推理请求。',
  catalog_refresh_failed: 'Qoder 模型目录自动刷新未完成，本次未发送推理请求；会按重试预算自动重试。持续失败请检查网络，用 /qoder-models 手动刷新；仅登录失效时重新登录并开启新会话。',
  catalog_changed_select_again: 'Qoder 模型目录或上下文能力已变化，本次未发送推理请求。请用 /model 重新选择模型。',
  catalog_model_unavailable: '当前 Qoder 模型已不在可用目录中，本次未发送推理请求。请用 /qoder-models 查看目录，再用 /model 选择可用模型。',
  catalog_account_mismatch: 'Qoder 目录与请求账号不一致，本次未发送推理请求。请恢复原账号；切换账号须开启新会话。',
  reasoning_controls_not_validated: '当前 Qoder 目录不支持所选思考档位，本次未发送推理请求。请用 /model 核对模型并选择受支持的思考档位。',
  credential_expired_login_with_qodercli: 'Qoder login expired. Log in normally with Qoder CLI using the SAME account, then submit again. No automatic refresh or replay occurred.',
  oauth_login_required: 'Qoder browser login expired. Use /login qoder, then start a new session.',
  oauth_refresh_unproven_login_required: 'Qoder refresh outcome is unproven. It will not be replayed. Use /login qoder, then start a new session.',
  oauth_refresh_already_attempted_login_required: 'This Qoder refresh token was already attempted. Re-login and start a new session; do not delete refresh-attempt guards to retry.',
  // The agent directory is shared with Pi, which creates it with the default
  // mode. This code now only survives a re-check the extension cannot fix.
  oauth_device_id_unavailable: 'Qoder 安装设备 ID 不可读写（$agentDir/qoder-device-id），本次未发送或存储凭据。检查该路径的权限（目录 700、文件 600、不能是符号链接）后重试；删除它等于换一台新设备，会让已绑定会话需要新会话。',
  account_changed_start_new_session: 'Qoder account changed. Restore the original account or start a new session; existing history was not dispatched.',
  http_413: 'Qoder 拒绝了这次请求的体积（HTTP 413）。图片是最常见的来源；本次按上下文溢出处理，会压缩后重试一次。仍失败请 /compact，或删除带图片的旧消息，或开新会话。',
  oauth_login_timeout: 'Qoder 登录超过五分钟未完成，本次未存储凭据。请重新运行 /login qoder。',
  oauth_aborted: 'Qoder 登录已取消，本次未存储凭据。',
  oauth_login_failed: 'Qoder 登录未完成，本次未存储凭据。请重新运行 /login qoder；仍失败请检查网络是否可达。',
};