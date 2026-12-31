# pi-ssh-tools 安全与正确性审计报告

- 审计范围:当前目录全部源码(`askpass.ts`、`transport.ts`、`channel.ts`、`index.ts`、`session.ts`)、`test/`、`scripts/`、CI 配置与文档;逐文件阅读,未做猜测。
- 审计背景:新增密码登录功能(SSH_ASKPASS 代理机制)。审计日期基于工作区未提交状态(askpass.ts 为新增文件)。
- 共 **15** 条发现:**高 1 条,中 3 条,低 11 条**,按严重度排序如下。

---

## 高

### H-1 Windows askpass runner(.cmd)将服务器可控的 prompt 经 `%*` 展开进 cmd 解析器,存在本地命令注入风险

- **严重度**:高
- **位置**:`askpass.ts:116-119`(ASKPASS_RUNNER_WINDOWS);配合 `askpass.ts:75`(prompt 取自 argv)、`askpass.ts:355-366` + `index.ts:378-397`(交互式会话默认武装 askpass)
- **描述**:SSH 的 askpass 提示文本(prompt)由**远端服务器/中间人完全控制**(密码提示、keyboard-interactive 提示均可携带任意文本)。Win32-OpenSSH 调用 askpass 时把 prompt 作为单个 argv 传入,Windows 上以 MSVCRT 约定(`\"` 反斜杠转义)构造命令行;而 `.cmd` 由 cmd.exe 解析,cmd **不识别反斜杠转义的引号**,内嵌 `"` 会翻转 cmd 的引号状态,使 prompt 中的 `&`、`|`、`>`、`^` 落到引号外被当作命令分隔符执行(例如 prompt 含 `x" & calc.exe & rem` 即可能执行任意本地命令)。另外 cmd 在批处理解析阶段对 `%VAR%` 做环境变量展开(即使处于引号内),prompt 中的 `%` 序列同样不可控。由于 `pipeSpawnEnv` 在任何可提示 UI 的交互式会话中对**每次** ssh spawn 都注入 `SSH_ASKPASS`(index.ts:378-397, canPrompt 为真即武装),Windows 原生/WSL 管道路径默认处于暴露面。POSIX runner(`askpass.ts:111-113`,`sh` + `exec "$NODE" "$MAIN" "$@"`)不做二次解析,不受影响。测试仅覆盖良性 prompt(`test/askpass.test.mjs:180-206`),未覆盖元字符 prompt。
- **建议**:不要用 `.cmd` + `%*` 转发 argv。推荐:① 提供一个微型原生 `.exe` shim 作为 SSH_ASKPASS(直接以 argv 语义读 prompt,再向 broker 发请求);或 ② 用受支持的二进制加载方式替代批处理。短期缓解:把 prompt 改为经环境变量/临时文件传递不可行(ssh 只经 argv 传入),因此至少应在受控环境验证 Win32-OpenSSH 对含 `"` 的 argv 的实际引号策略,并在确认前于文档标注 Windows + 恶意服务器组合的风险;同时为 runner 增加元字符 prompt 的回归测试。

---

## 中

### M-1 【既有问题确认】mux/nativ­e transport 认证失败后得到空 cwd 的会话(已知既有问题,非本次改动引入)

- **严重度**:中(正确性;用户要求确认的已知问题)
- **位置**:`session.ts:68-71`(defaultSessionDeps.resolveCwd 忽略 exitCode);`transport.ts:933-947`(MuxTransport.exec 对 ssh 255 以 resolve 而非 reject 返回);`session.ts:125,135`(open 直接采用 resolveCwd 结果);`index.ts:444-494`(openOrSwitch 的 AUTH_DENIED 清理逻辑因此不触发)
- **描述**:`resolveCwd` 只取 stdout 不看退出码。SessionTransport 通道认证失败时 exec 会 reject,open 正确失败;但 MuxTransport(`native`/`wsl`)对 `ssh` 退出码 255(stderr 含 "Permission denied")**正常 resolve**,stdout 为空 → `resolveCwd` 返回 `""` → `manager.open` 成功创建 `remoteCwd=""` 的会话并通知 "SSH mode on: host ()"。后果:① 认证失败的会话被当作打开成功;② `openOrSwitch` 的 catch(index.ts:468-488)永远不执行,已存密码不会被清除、不会走密码重试流程,与 README.md:116 "auth 失败自动清除" 的契约矛盾;③ 后续 ssh_bash 以 `cd ''` 落在远端 home,每次调用都失败。已确认为既有问题(与密码登录无关,`upstream/index-0.1.6.ts` 同样直接使用 stdout)。
- **建议**:`resolveCwd` 校验 exitCode 非 0 时抛错(与 `SshSession.ok` 一致),或在 `manager.open` 中拒绝空 cwd;这样 mux 认证失败将正确进入 openOrSwitch 的 AUTH_DENIED 分支(清密码/重试)。

### M-2 交互输入的密码/口令在未经认证验证前即写入长期缓存,后台重连不会清除陈旧密码

- **严重度**:中
- **位置**:`askpass.ts:475-476`(缓存命中直接回答)、`askpass.ts:505`(首次 prompt 答案立即 `passwords.set`);`transport.ts:710-742`(SessionTransport 重连复用 provider 的缓存密码)、`transport.ts:806-826`(ensureChannel 每次取缓存);清除仅发生在 `index.ts:471-477`(/ssh open 流程)、`index.ts:505-510`(/ssh off)、`index.ts:770-783`
- **描述**:askpass broker 对**任何**提示(包括加密私钥的 passphrase 提示)都会把用户首次输入缓存为该 remote 的"密码"(askpass.ts:505)。问题:① 若用户输入的是 passphrase 或输错的密码,它会被静默缓存并在此后每次重连/每次命令中反复提交(触发 fail2ban 类限制);② 会话已建立后服务器改密,SessionTransport 的自动重连(含心跳探针,transport.ts:780-801)会持续用陈旧密码认证失败,但没有与 index.ts:471-477 等价的后台清除路径——陈旧密码一直驻留内存并被反复发送;③ passphrase 与 password 共用同一缓存槽,互相污染。
- **建议**:把"缓存"从 broker 内部延迟到认证成功之后(由 open/transport 流程在收到成功结果时显式 `passwords.set`);或在 SessionTransport/MuxTransport 检测到 255 + 认证拒绝时回调 `broker.clear(remote)`;并按提示类型(prompt 形态)区分 passphrase 与 password 的缓存键。

### M-3 WSL askpass helper 使用固定可预测路径,存在跨用户 symlink/文件所有权 TOCTOU,可导致密码向其他本地用户泄露

- **严重度**:中(前提:多用户 WSL 发行版;单用户发行版降级为低)
- **位置**:`askpass.ts:123`(WSL_ASKPASS_HELPER_PATH = `/tmp/pi-ssh-askpass.sh`,固定值);`transport.ts:528-531`(`umask 077; cat > "$1" && chmod 700 "$1"`,跟随 symlink、不校验所有权);`askpass.ts:121-128`(helper 回显 `$PI_SSH_PASSWORD`);`transport.ts:544-566` + `askpass.ts:161-173`(每次密码认证 spawn 前向该路径写入并经 WSLENV 转发密码)
- **描述**:安装目标是 sticky `/tmp` 下的固定名字。同一 WSL 发行版内的其他 Linux 用户可以:① 预置同名 **symlink** 指向任意文件,`cat >` 会跟随 symlink,以安装者权限(发行版默认用户若为 root 则是 root)向攻击者选定的文件写入固定内容(任意文件覆盖/破坏);② 预创建归攻击者所有的同名普通文件——若安装者是 root,`cat >` 成功而 `chmod 700` 不改变所有权,文件仍归攻击者,攻击者此后可随时改写 helper 内容,把 `$PI_SSH_PASSWORD` 抄送到自己的文件,在下一次密码登录时**截获用户密码**。此外 helper 安装后永不清理,机制长期 armed。
- **建议**:改为 `mktemp -d` 创建 0700 私有目录后写入并在目录内 `mv` 原子就位(路径每进程随机),或安装前校验路径非 symlink(`[ -h "$1" ]`)且属主为当前用户(`[ -O "$1" ]`);会话结束(`/ssh off`、session_shutdown)时删除 helper。

---

## 低

### L-1 ensureWslAskpassHelper 的就绪标志是模块级单例,不区分 WSL 发行版,多发行版下密码认证静默失效

- **严重度**:低
- **位置**:`transport.ts:544-566`(`wslAskpassHelperReady` 为模块级 boolean;安装经 `buildTransportExecInvocation` 带 `-d <distro>`)
- **描述**:主机 A(发行版 Ubuntu)安装成功后标志置 true;主机 B(发行版 Debian)跳过安装,但 spawn env 仍指向 `/tmp/pi-ssh-askpass.sh`,该发行版内文件不存在 → ssh 的 askpass exec 失败 → 认证失败。无泄漏,但密码登录对第二个发行版静默损坏,且失败形态(askpass 不存在)易误判为密码错误。
- **建议**:以发行版标识(distro + 可选 sshBinary)为键维护 `Map<string, boolean>`,或每次使用前校验 helper 存在(`test -x`)。

### L-2 ensureStarted 与 stop 竞态:进行中的 startOnce 会"复活"已关闭的 IPC endpoint

- **严重度**:低
- **位置**:`askpass.ts:261-269`(ensureStarted 缓存 `starting` promise)、`askpass.ts:317-347`(stop 不重置 `starting`)、`askpass.ts:283-296`(startOnce 收尾无条件写回 `this.server/this.handlePath`)
- **描述**:若 `stop()`(如 session_shutdown)与 `ensureStarted()` 并发,startOnce 稍后完成时会把已 close 的 server 与旧 handlePath 写回 broker 状态;此后 `pipeSpawnEnv` 返回指向死管道的 env,认证失败或挂起。无秘密泄漏(token 已被 stop 清空)。
- **建议**:引入世代计数器:startOnce 收尾前检查世代,stop() 时使当前 `starting` 失效并置 null。

### L-3 交互 prompt 超时后用户迟到的输入被静默丢弃

- **严重度**:低
- **位置**:`askpass.ts:486-504`(Promise.race 与 promptTimeoutMs 定时器)、`askpass.ts:415-435`(单飞 inflight 生存期独立于超时)
- **描述**:120s 超时后 ssh 收到 `canceled`,但共享的单飞 dialog 仍打开;用户最终输入的密码既不返回给 ssh 也不写入缓存,静默丢失,需重新触发连接才会再次提示。
- **建议**:超时后为迟到答案挂 `then` 写入缓存,或超时时主动取消/收起 dialog。

### L-4 AUTH_DENIED 依赖英文 "Permission denied" 字面匹配本地化 stderr,且可被服务器 banner 误触发

- **严重度**:低
- **位置**:`index.ts:80`(`AUTH_DENIED = /Permission denied/`)、`index.ts:468-488`(匹配 error.message;message 含 ssh stderr 及远端 banner 文本,如 session.ts:97-103 拼接的 stderr)
- **描述**:① 非英文 locale 下 ssh 的认证失败消息被本地化,字面匹配失效 → 密码清除/重试流程不触发;② 反向地,恶意服务器可在 pre-auth banner(进入 stderr)中打印 "Permission denied" 使客户端误判认证失败、清除已存密码并无必要地进入密码重试(重试会把密码发给该服务器——攻击者本也可直接禁用公钥认证索要密码,故无权限提升,仅为语义脆弱性)。
- **建议**:以 ssh 退出码 255 为前置条件,并匹配更稳定的机制信号;至少同时接受多语言变体,并考虑仅信任首行 ssh 自身诊断而非整段 stderr。

### L-5 ssh_read/ssh_write 与 ssh_edit 的远端路径边界策略不一致

- **严重度**:低
- **位置**:`index.ts:279-318`(resolveRemoteFilePath 允许 remoteCwd 之外的绝对路径)对比 `index.ts:160-182`(remoteRelativePath/toLocalEditPath 对 ssh_edit 拒绝 cwd 之外路径)
- **描述**:ssh_edit 强制"必须位于活动工作目录",而 ssh_read/ssh_write 可读写任意远端绝对路径。这不是漏洞(agent 本可经 ssh_bash `cd` 到任意目录,remoteCwd 只是 UX 约束而非沙箱),但策略不一致容易让使用者对安全边界产生错误预期,也使 ssh_edit 的报错("outside the active SSH working directory")看起来像沙箱保证。
- **建议**:统一三种文件工具的路径策略,或在工具描述与 README 中明确 remoteCwd 仅是默认目录约定、不构成访问控制。

### L-6 服务器可控的 ssh stderr/错误文本未经净化直接进入 TUI 通知

- **严重度**:低
- **位置**:`index.ts:469-470`(`SSH session failed: ${message}`)、`index.ts:491-493`;文本源头含远端 banner/MOTD(`channel.ts:193-200` 将 stderr 原文记入 lastError;`session.ts:97-103` 拼入错误消息)
- **描述**:askpass 的 prompt 侧做了保守字符集净化(askpass.ts:181-196),但错误通知路径把服务器可控文本原样交给 `ui.notify`,依赖 pi TUI 自身的转义处理。若宿主 UI 直接渲染原始字符串,恶意服务器可用 banner 注入终端转义序列。
- **建议**:与 parsePasswordPrompt 一致,对进入通知的远端来源文本做可打印字符过滤/剥离 ANSI 转义。

### L-7 RUN 帧整行一次性 write,无背压处理,大文件传输造成内存峰值

- **严重度**:低
- **位置**:`channel.ts:310-316`(`child.stdin?.write(line)` 忽略返回值与 `drain`);`ssh_write` 将整个文件内容 base64 后放入同一协议行(`index.ts:325-332` → `channel.ts:250-260`)
- **描述**:写入大文件(或超长脚本)时整行在本地与管道缓冲中累积,无分块与 drain 等待,可能造成 pi 主进程内存峰值与高水位阻塞;协议本身无帧长上限。功能上通常仍能完成,属健壮性问题。
- **建议**:按块写并 `await once(stdin, "drain")`;为大 stdin/脚本设置大小上限并报错,或改用独立的 stdin 数据通道(复用现有 `< "$tok.in"` 机制)。

### L-8 WSL helper 与 runner 文件生命周期残留:helper 永不删除,异常退出时 runner 残留

- **严重度**:低
- **位置**:`transport.ts:544-566`(helper 无任何删除路径);`askpass.ts:302-315`(runner 目录仅在 `stop()`,即 `index.ts:777-783` session_shutdown 时删除);`index.ts:770-775`(session_start 只 clearAll 不 stop)
- **描述**:WSL helper(`askpass.ts:123-128`,内容无秘密)在发行版文件系统中无限期残留且机制长期可用;POSIX 上 pi 进程崩溃时 0700 runner 目录与 socket 残留于 /tmp(0600/0700 保护,内容无秘密,风险低但不整洁)。
- **建议**:会话关闭时删除 WSL helper(与 M-3 的随机路径改造配合);broker 启动时清理本用户 `pi-ssh-askpass-*` 陈旧残留。

### L-9 session_start 只清密码不关闭 broker IPC server,端点常驻进程生命周期

- **严重度**:低
- **位置**:`index.ts:770-775`(仅 `broker.clearAll()`)对比 `index.ts:777-783`(session_shutdown 才 `broker.stop()`)
- **描述**:新 pi 会话开始后 IPC server 与 runner 文件继续存活。此时 `tokenToRemote` 已清空,所有请求返回 403,无密码泄露路径,但端点与临时文件无必要地常驻,扩大攻击面(探测/DoS 面)。
- **建议**:session_start 时同样 `await broker.stop()`,broker 在需要时按需重启(ensureStarted 已支持)。

### L-10 开发脚本用 JSON.stringify 生成远端 shell 引号,转义语义不匹配

- **严重度**:低
- **位置**:`scripts/verify-session.mjs:62`、`scripts/verify-mux.mjs:24`(`cd ${JSON.stringify(dir)} && pwd`)
- **描述**:JSON 字符串转义与 POSIX 双引号语义不同:`$`、反引号不被转义(远端可被展开),控制字符的 `\uXXXX`/`\n` 也不符 shell 语义。参数来自本地开发者自身,自伤性质,但易形成可被复制的坏模式(源码其余路径均正确使用 `shellQuote`,transport.ts:596-598)。
- **建议**:改用已导出的 `shellQuote()`。

### L-11 密码遮罩回显精确长度,且 JS 字符串密码无法主动擦除

- **严重度**:低(信息性)
- **位置**:`index.ts:104-146`(render 显示 `"*".repeat(value.length)`;handleInput 拼接字符串)、`askpass.ts:207-237`(PasswordStore 以字符串存储)、`askpass.ts:467-506`(密码经 JSON/Buffer 多副本转递)
- **描述**:① 遮罩对话框按真实长度回显 `*`,肩窥可读出密码长度;② Node 字符串不可变,密码在 GC 前驻留堆中多处(JSON 解析副本、管道缓冲),无法主动清零——平台固有限制,"memory only" 的实际含义是"进程生命周期内内存驻留"。
- **建议**:文档明确上述限制;可选:遮罩显示固定长度或仅显示"已输入 N 字符"以隐藏长度;无更多可行擦除手段(除非改用 Buffer 并接受复杂度)。

### L-12 accept-new 主机键默认与密码认证叠加,首连 MITM 可捕获密码

- **严重度**:低(已文档化,建议增加运行时提示)
- **位置**:`transport.ts:353-357`(StrictHostKeyChecking=accept-new 默认开启)+ `askpass.ts:355-366`(密码认证武装);`README.md:151-156` 已记录该取舍
- **描述**:首次连接自动信任主机键后,若该连接走密码认证,中间人可直接捕获密码(而非仅会话)。README 已如实记录,代码层无任何一次性提醒。
- **建议**:passwordAuth 武装且 known_hosts 中无该主机时,在 TUI 给出一次性警告(或要求显式确认),行为保持不变。

### L-13 后台重连/心跳的探针命令无超时,黑洞连接可使心跳链挂起

- **严重度**:低
- **位置**:`transport.ts:780-801`(heartbeat 调用 `this.exec(remote, ":")` 未传 timeoutSeconds)、`transport.ts:700-717`(exec 无超时即无限等待通道关闭)
- **描述**:TCP 黑洞(对端无响应不重置)时心跳探针永久挂起,`probing` 常驻 true 使后续心跳全部跳过,状态栏无法反映真实健康状况;用户命令仍受工具层超时保护,故影响限于诊断滞后。
- **建议**:给探针加固定超时(如 serverAliveInterval 的一半),超时按通道死亡处理。

### L-14 并发 /ssh 打开同一主机可泄漏一个未处置的 transport

- **严重度**:低
- **位置**:`session.ts:115-140`(open 无并发防护:两次 open 同一 remote 各建 transport,后者 Map.set 覆盖前者,前者 transport 未 dispose)、`index.ts:656-767`(/ssh handler 可重入)
- **描述**:JS 单线程下 handlers 在 await 点交错;用户/agent 快速重复 `/ssh host` 时两个 open 并发,前一个 transport(可能已建立 TCP 连接)被覆盖且永不 dispose,连接泄漏;`activeSession` 指向后者。
- **建议**:manager.open 按 remote 串行化(每 remote 的 in-flight promise 去重),或在覆盖前 dispose 旧 transport。

### L-15 测试/脚手架杂项:测试通过,但密码特性缺少负路径覆盖;CI 日志未入库(确认无泄漏)

- **严重度**:低
- **位置**:`test/askpass.test.mjs:180-206`(runner 仅测良性 prompt)、`test/askpass.test.mjs:215-262`(无"prompt 超时/迟到答案"与"并发同 remote 单飞"用例);`.ci-mac.log`/`.ci-npm.log` 为未跟踪本地产物(`git ls-files` 无 .log,`.gitignore:2` 已忽略),未发现秘密入库;`upstream/index-0.1.6.ts` 为上游快照,未见硬编码凭据
- **描述**:密码登录的对抗性负路径(元字符 prompt、超时竞态、token 重放、helper 路径篡改)均无测试;现有测试(`test/*.test.mjs`,86 个)对注入与泄漏的正向断言覆盖良好(`buildSshInvocation`/sessionDir 敌意值/远端拒绝等,invocation.test.mjs:77-105、transport.test.mjs 全程离线)。
- **建议**:按 H-1/M-2/M-3 的修复补对应回归测试(元字符 prompt 的 runner 快照、超时迟到答案、helper 路径 symlink 拒绝)。

---

## 附:重点复核且未构成发现的项

- **注入面**:`assertSafeRemote`(transport.ts:530-538,前导 `-` 与字符集白名单)、`SAFE_SESSION_DIR/SAFE_SESSION_SHELL`(transport.ts:124-126,拦截 `"`/`$()`/反引号/换行,invocation.test.mjs:77-105 有敌意值回归)、`shellQuote`(transport.ts:596-598)与所有远端路径拼接(index.ts:320-356)均正确引用;`channel.ts:31-100` 协议帧的 tok 白名单(`channel.ts` loop 中 `case "$tok" in *[!A-Za-z0-9]*) continue`)阻断路径穿越;`CHANNEL_LOOP` 以独立子 shell + 文件重定向隔离 stdin,`umask 077` 保护远端临时文件。未发现可利用的命令注入(除 H-1 的 cmd 解析面)。
- **秘密处理**:pipe 路径的 spawn env 不含密码(askpass.ts:136-152,测试 askpass.test.mjs:48-70 断言);WSLENV 路径的密码仅出现在同用户可读的 wsl.exe 进程环境(README.md:139-142 已文档化取舍);runner/主要脚本均无秘密;`/ssh status` 仅显示 "set (memory only)"(index.ts:692);HMAC token 为进程级随机密钥 + timingSafeEqual 比较(askpass.ts:241-255),unix socket 0600(askpass.ts:286-293)、POSIX runner 目录 0700(askpass.ts:302-311)。
- **Windows 命名管道默认 DACL** 未显式限制为创建者(依赖 token 保密),token 为 256-bit HMAC,其他用户可连接但无法通过校验,仅构成探测/DoS 面,不单独列为发现(已并入 L-9 的端点生命周期建议)。
- **mux 空 cwd 已知问题**:见 M-1,已确认为既有问题(session.ts:68-71 忽略退出码 + transport.ts:933-947 的 255-resolve 组合),与本次 askpass 改动无关。

---

## 修复状态(审计后第二轮)

| 发现 | 状态 | 处理 |
| --- | --- | --- |
| H-1 Windows runner `%*` 注入面 | ✅ 已修复 | `.cmd` 不再转发任何 argv(prompt 为纯展示元数据,broker 回退用 session remote 标题);POSIX 保留安全的 `"$@"`;新增回归测试断言 runner 无 `%*`/`%1` |
| M-1 mux 认证失败空 cwd(既有) | ✅ 已修复 | `resolveCwd` 校验退出码,非 0 抛错(带 stderr 首行)→ mux 认证失败正确进入 openOrSwitch 的 AUTH_DENIED 分支 |
| M-2 密码在验证前入缓存/passphrase 污染/后台不清除 | ✅ 已修复 | ① 仅 password 形态 prompt(`isPasswordStylePrompt`)才写缓存,passphrase/验证码只转发不缓存;② 新增 `setAskpassAuthDeniedHandler`:Session/Mux transport 检测 exit 255 + "Permission denied" 且已武装时回调,后台重连失败也自动清缓存 |
| M-3 WSL helper 固定路径 TOCTOU | ✅ 已修复 | 改为 `mktemp -d` 新建 0700 随机目录 + 安装后校验返回路径形态;不再有固定可预测路径 |
| L-1 就绪标志不区分发行版 | ✅ 已修复 | 改为按 distro 缓存安装结果(`Map<distro, {dir, helperPath, config}>`),不再跨发行版共享 |
| L-2 ensureStarted/stop 竞态 | ✅ 已修复 | broker 引入世代计数:startOnce 完成时若已被 stop 则拆除 server/socket/runner,不复活 |
| L-3 超时后迟到答案丢失 | ✅ 已修复 | 超时响应 canceled 的同时挂 `inflight.then` 把迟到答案写入缓存(password 形态) |
| L-4 AUTH_DENIED 字面匹配脆弱 | ⏸ 保留 | 无权限提升后果;本地化 ssh 罕见;保持现状(文档未变更) |
| L-5 read/write 与 edit 路径策略不一致 | ⏸ 既有 UX 设计 | 与密码功能无关,未改动 |
| L-6 服务器文本进 TUI 通知 | ✅ 已修复 | 新增 `sanitizeRemoteText`(剥离 CSI/OSC/C1/C0 控制序列),应用于 openOrSwitch 错误通知与 status 详情 |
| L-7 RUN 帧无背压 | ⏸ 暂缓 | 需改协议写路径,无实机回归条件;风险为内存峰值非安全 |
| L-8 helper/runner 残留 | ✅ 已修复 | 新增 `removeWslAskpassHelpers()` 在 session_shutdown 清理 WSL 安装目录;runner 目录随 broker.stop 删除 |
| L-9 session_start 不停 broker | ✅ 已修复 | session_start 增加 `broker.stop()`,按需重新武装 |
| L-10 脚本 JSON.stringify 引用 | ✅ 已修复 | verify-session/verify-mux 改用 `shellQuote()` |
| L-11 遮罩长度可见/字符串不可擦除 | ✅ 已文档化 | README 注明长度可见与"memory only = 进程生命周期"的实际含义 |
| L-12 accept-new + 密码叠加 | ✅ 已缓解 | 密码对话框提示行注明"首连信任 host key (accept-new)" |
| L-13 心跳探针无超时 | ✅ 已修复 | 探针带 `max(5, interval/2)` 秒超时,黑洞不再挂住心跳链 |
| L-14 并发 open 泄漏 transport | ✅ 已修复 | `SshSessionManager.open` 按 remote 单飞去重,并发打开共享同一结果 |
| L-15 负路径测试缺失 | ✅ 已补 | 新增 7 个测试:runner 无 argv 转发、passphrase 不缓存、超时迟到答案入缓存、并发单飞对话框、启动竞态、无 argv 取回缓存、isPasswordStylePrompt 分类 |

全量回归:`npm test` 93/93 通过。
