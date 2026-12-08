# 滚动曝光成像板与显示校验

本地模拟板卡，Node.js 22+（无第三方依赖）。运行 npm test 检查板卡、来件及既有读取端。

node sensor.mjs left 0 独立盘 或 right 启相机板。TCP 一条 UTF-8 JSON 行，响应一条 JSON。status 给本机启动、当前装配、实存环和已开始读数；configure 需 boot、递增 epoch、orientation(normal/mirror)、integration_us（400或800）、row_us（120或200）和可选 mount（夹持器标识），必须没有正在曝光的帧。thermometer 带 boot 和 bounds，由独立温度计注入测量上下界，未知时传 null；trigger 会把当时实际夹持器和温度范围写入触发历史。trigger 带 boot、mode（dark/flat/scene）、seed、trigger_us 和 capture，当次真实触发开始逐行原始片；advance 给 rows 将该数量行送入 DMA。drop 模拟实际中断。环最多三次写入，读取需 boot、epoch、write、first；覆盖或不存在返回错误。重开废弃未读原始环，旧触发事实仍在当地盘。write 是绝对物理写次，帧号和槽号可回卷。
相机启动时可额外指定一个实际 lamp.mjs 的盘作为照明接线，可继续传另一个盘连接独立内置灯与共用参考。现场 dark/flat/scene 的曝光会按积分落入实际灯档记录的时长、lux 和采用增益改变 RAW 字节。`trigger` 增 `common_offset` 作为本次两端在仿真台架上的时钟偏移，灯盘采用共同微秒。`arm` 需 boot、setting、not_before_us（相机时钟）、integration_us（200、400、800、1600）、gain_q8（256、384、512、768）。仅无进行中帧且无旧待装载时接受，实际装载在达到该时标的新帧触发；status 的 latches 和 started 分别给实际采用与当次采样事实。`hold` 需 boot、epoch、write、claim，将完整且仍在原始环的帧放入两个独立保持页之一；`read-hold` 需 boot、claim、first，`release-hold` 带 boot、claim。保持页不随原始环覆盖而丢，存活于本次相机启动。
左RAW10每组四像素依次写4个高8位和1个低2位拼合字节（像素0低2位占低位）；右RAW12每组两个像素写2个高8位及1个低4位拼合字节（像素0低位）。每行16像素，12行。原生片小端26字节头为0x734d、boot、epoch、frame、slot各u16；trigger_us u32，first_row、n_rows、integration_us、row_us各u16；bits、stride、orientation（0正常、1反排）、mode（1暗、2平、3试件）各u8。后面是n行原始字节，末四字节CRC32 IEEE覆盖头和payload。触发时标是本机第一行起点，其后每行间隔row_us；每行积分持续integration_us。calibration.json 中的校准片与装夹、量程、参考范围要和实际有效读回核对。
node lamp.mjs 0 光源盘 为独立参考光源。末尾增加 left 或 right 则启动对应台的独立内置灯，使用单独的盘，不可插拔且只能切换 dim/off；可在参考光源借给另一台期间实际用于预览。status 给当前接头与时段历史；insert 需 boot、bench、at_us、witness=detent，pulse 带 bench、reference、at_us、until_us、mode（off/dim/bright），withdraw 带 witness=free。光输出范围属于独立测量，重开保持实体插接。shared-plate.json 的资源单位是公共毫秒，frame-events.json 的逐行灯时段和相机触发是独立短轴微秒，历史案例分开保存。相机命令不会替换灯具真实记录。
node display.mjs left 0 屏盘（或right）是物理扫描屏，allocate 带 boot、card、frame、map，write 带 frame、first（字节偏移，从0顺接且16倍数）、bytes base64。整帧为192个读者灰度字节。arm 带 blank（目标垂直空白计数）；tick 带 blank，屏幕只在实际达到空白后更新 visible。重开丢待采用内存，保留此前屏上已显示的实体卡和像素。node optical.mjs 0 读头盘 对应显示屏盘 提供 HTTP GET /actual，独立读取当前实际卡、像素、图版和摘要；不负责图像资格。node print-desk.mjs drawer 0 盘 或 screen 可分别启动。GET/POST /cards，写入 site、card、frame、receipt、calibration、scope 及 kind(preview/accept/return)。接收台只登记真的在该端出现的操作，不推定相机色值。旧图柜读端 node legacy-pgm.mjs fixtures/old-preview.pgm fixtures/old-preview.json 只检查固定 PGM 原件、像素摘要和当前报告的有效行。
`node raw-vault.mjs 0 封存盘` 是独立原件存储。TCP JSON 行，`open` 带 boot、card、source；`write` 带 card、first（字节偏移）及 bytes（base64），不超过 8192 字节；`flush` 带 card、真实写入内容的 sha256，物理持久后才可通过 `read` 带 card 读回。未刷入的写缓存可用 `drop` 丢弃，重启也丢失，已经保存的 card 不可覆盖。`status` 区分两者。封存盘只负责字节和摘要，不解码、追认或校验相机资料的标定资格。
所有镜头、光源、台面与实体资料用于本地合成教学；没有实际光学设备依赖。

## 驱动与交接程序（本仓库新增）

这些程序只与仓库内的模拟设备在本机回环上通信，不接真实显微镜。两者都用实读回来的原生行片，不把显示预览当成测量，也不凭预算表或一批图片替代实际采集。

- `lib/` 是公共层：`raw.mjs`（RAW10/RAW12 解包与编码、CRC 与片头身份）、`frame.mjs`（只按同一 boot/epoch 拼合行片）、`timing.mjs`（逐行真实积分区间与灯覆盖）、`calibration.mjs`（同装配校正、饱和与坏点、按目标的量化测量）、`mapping.mjs`（四点有界地标的透视拟合、反向装配、落到设备列）、`exposure.mjs`（按实拍和采用档位决定下一次照测，区分收敛 / 相邻档失效 / 时间或灯不够）、`schedule.mjs`（一套参考光电片的两台排期与出图承诺）、`session.mjs`（一台相机+灯+屏+光学读头+封存盘的工作流）、`control.mjs`（本地 HTTP 控制面）。
- `camera-driver.mjs`：直接驱动相机板，可 status / configure / trigger / advance / read / read-frame / arm / hold / read-hold / release-hold / inspect。`read-frame` 按片头走回所有实际行，缺行列为未产生。
- `session-driver.mjs`：每条命令可用 `--camera/--lamp/--display/--optical/--vault` 接本机设备盘；`script 脚本.json` 在一个常驻会话里按步执行（`assemble`、`calibrate-live`、`capture`、`measure`、`show`、`verify`、`physical`、`hold`、`archive`、`register`、`report`），与单条命令共用同一组规则。`replay` 用 fixtures 里真实落盘的行片跑完整核对（拒绝跨代拼接、逐行灯覆盖、分别量亮边与暗纹、两种参考灯选择、局部映射的行请求）。
- `handoff-driver.mjs`：`schedule` / `branch` 给出教师可选的两种先后顺序及各自图柜能领的完整样图与另一台预览；`register-map` 产出落到设备列的行请求；`serve` 用 `--camera/--display/--optical/--vault` 起控制面；`card` 让受理端实际登记一件卡。
- `acceptance-run.mjs`：一条命令起两台真实的本地相机、内置灯、屏、光学读头、封存盘与收件台，现场采集暗/平场和试件、实际展示并通过光学端核对、把原始行封存并独立读回、再登记一份收件。`CHOICE=left-first|right-first` 选参考光电片先给哪台。

示例：

```
npm test
node session-driver.mjs replay
node handoff-driver.mjs schedule --shared fixtures/shared-plate.json --choice left-first
node acceptance-run.mjs
```

现场会话可这样连一台真实本地台架（端口由各模拟器启动时打印）：

```
node session-driver.mjs script steps.json --bench right \
  --camera <相机端口> --lamp <灯端口> --display <屏端口> \
  --optical <光学端口> --vault <封存端口>
```

`steps.json` 例如：`{"steps":[{"op":"assemble","epoch":2,"orientation":"mirror","mount":"guide-D5","tempLo":18,"tempHi":25},{"op":"calibrate-live","integration":400,"gain":256,"triggerUs":1000,"chunks":"12"},{"op":"capture","mode":"scene","seed":5,"triggerUs":3000,"capture":"scene-1","chunks":"12"},{"op":"show","card":"card-R","frame":"scene-1","map":"guide-D5","blank":3,"fromCapture":true},{"op":"verify"},{"op":"hold","write":2,"claim":"raw-R"},{"op":"archive","claim":"raw-R","card":"vault-R"},{"op":"report","claim":"raw-R","optical":true}]}`。

现场测量规则：只有新帧触发时才采用 `arm` 的积分/增益，未到新帧的旧帧仍用旧档并写进它自己的行片头；灯覆盖按每行自己的积分区间从灯盘记录计算，跨档的行只保留可观察范围与不确定区；旧校准片在 boot/epoch/装夹/温度带任一不匹配时整张失效；饱和像素缩暗后也不能当可恢复像素；显示只有到达真实垂直空白才算已展示，屏重开后待切缓冲丢失但已展示实体卡仍由光学端读回；只有外部已实际保存且独立读回的原生行才能在相机缓存丢失后继续复核原图。
