//! 斗鱼直链续流（ported & adapted from upstream `chen-zeong/DTV` @4444c9c).
//!
//! 斗鱼下发给第三方的 flv 直链寿命固定 300 秒，到点 CDN 主动 EOF，与网络、
//! 主播、CDN、清晰度无关（实测各线路误差 < 0.5s）。官方网页端每 ~300 秒重新
//! 调一次取流接口续签。续接之所以成立，是因为斗鱼 flv tag 用的是推流会话的
//! **绝对时间戳**：重新取流后时间轴延续而非归零，因此无需改写时间戳，只要
//! 丢掉新流的文件头与初始化 tag（onMetaData / sequence header），并从第一个
//! 时间戳越过已转发位置的关键帧接上即可。
//!
//! 与上游不同点：本项目的代理是**单 pump + broadcast** 架构（多个客户端共享
//! 一条上游连接，并给迟到客户端回放 primer），所以这里只提供解析/时间轴/取流
//! 原语，实际的续流循环写在 `proxy.rs` 的 pump 里。
//!
//! 为什么必须做时间轴去重：CDN 在新连接上会**回吐一个 GOP 的历史缓冲**，其
//! 时间戳小于我们已经转发出去的位置。若不丢弃，播放器会看到时间戳倒退，通常
//! 直接报解码错误 / 显示「重播」——这正是「过几分钟就要刷新」的成因。

use bytes::{Bytes, BytesMut};
use futures_util::StreamExt;
use reqwest::Client;
use std::time::{Duration, Instant};

/// 斗鱼直链的硬性寿命。
pub const STREAM_TTL: Duration = Duration::from_secs(300);
/// 虎牙直链的硬性寿命（2026-12-11 真机：tx/al/hs 三条线都会静默停发、TCP 不断开，
/// 签名会话墙**不固定**：14:43 场 172-184s，15:59 场 139.5s）。按最早实测墙
/// 139.5s 倒推：TTL 120s - RENEW_LEAD 20s = ~100s 预取拼接，余量 ≥39s。
/// 180s 旧值（160s 预取）会漏掉 <160s 的墙，用户仍看到缓冲烧干后的 ~1s 转圈。
pub const HUYA_STREAM_TTL: Duration = Duration::from_secs(120);
/// 提前多久开始建中继连接。必须大于「CDN 回吐缓冲深度 + 一个 GOP」：
/// 回吐深度实测 4~10s，GOP 约 2~5s；中继要先追到直播沿、再等到下一个 IDR
/// 才能做对齐切换，这两步都必须在旧流 EOF 之前完成，否则只能退回会花屏的
/// 兜底拼接。20s 余量对应的额外带宽约每次续流 10MB，可接受。
pub const RENEW_LEAD: Duration = Duration::from_secs(20);
/// 预取失败后的重试间隔。
pub const RETRY_DELAY: Duration = Duration::from_millis(500);
/// 后台中继最长等待时间：EOF 时若中继仍未就绪，超过这个时间就自己同步开一条，
/// 不能让客户端干等着画面冻结。
pub const STAGE_TIMEOUT: Duration = Duration::from_secs(25);
/// 连续取流失败多少次后放弃。
pub const MAX_CONSECUTIVE_FAILURES: u32 = 5;
/// 解析缓冲的上限。单个 FLV tag 远小于此值，超过即说明字节流无法按 FLV 解析。
pub const MAX_PENDING_BUFFER: usize = 8 * 1024 * 1024;

pub const TAG_TYPE_AUDIO: u8 = 8;
pub const TAG_TYPE_VIDEO: u8 = 9;
pub const TAG_TYPE_SCRIPT: u8 = 18;

/// 重新取流所需的上下文。仅斗鱼会设置，其余平台为 None 并因此保持直通行为。
#[derive(Clone, Debug)]
pub struct StreamRenewContext {
    pub room_id: String,
    pub quality: String,
    pub line: Option<String>,
    pub platform: String,
    pub follow_http: Option<crate::platforms::common::FollowHttpClient>,
}

#[derive(Debug)]
pub struct FlvTag {
    /// 完整 tag 字节：11 字节 tag 头 + data + 4 字节 PreviousTagSize。
    pub raw: Bytes,
    pub tag_type: u8,
    pub timestamp: u32,
    pub is_keyframe: bool,
    pub is_sequence_header: bool,
}

/// 增量 FLV 解析：喂入任意大小的字节块，按需吐出完整 tag。
#[derive(Default)]
pub struct FlvDemuxer {
    buf: BytesMut,
    header: Option<Bytes>,
    header_parsed: bool,
}

impl FlvDemuxer {
    pub fn push(&mut self, chunk: &[u8]) {
        self.buf.extend_from_slice(chunk);
    }

    /// 解析文件头（"FLV" + 版本 + 标志 + dataOffset，后随 PreviousTagSize0）。
    /// 返回 false 表示数据还不够，下次再试。
    fn try_parse_header(&mut self) -> bool {
        if self.header_parsed {
            return true;
        }
        if self.buf.len() < 13 {
            return false;
        }
        if &self.buf[..3] == b"FLV" {
            let data_offset =
                u32::from_be_bytes([self.buf[5], self.buf[6], self.buf[7], self.buf[8]]) as usize;
            let total = data_offset.saturating_add(4);
            if self.buf.len() < total {
                return false;
            }
            self.header = Some(self.buf.split_to(total).freeze());
        }
        self.header_parsed = true;
        true
    }

    /// 必须自行触发解析：调用方会先取文件头再取 tag。返回 None 表示本段没有
    /// （或已经取过）文件头。
    pub fn take_header(&mut self) -> Option<Bytes> {
        self.try_parse_header();
        self.header.take()
    }

    /// 缓冲越积越多却吐不出 tag，说明上游不是能按 FLV 解析的字节流。
    pub fn is_desynced(&self) -> bool {
        self.buf.len() > MAX_PENDING_BUFFER
    }

    pub fn reset(&mut self) {
        self.buf.clear();
        self.header = None;
        self.header_parsed = false;
    }

    pub fn next_tag(&mut self) -> Option<FlvTag> {
        if !self.try_parse_header() {
            return None;
        }
        if self.buf.len() < 11 {
            return None;
        }
        let data_size =
            ((self.buf[1] as usize) << 16) | ((self.buf[2] as usize) << 8) | (self.buf[3] as usize);
        let total = 11 + data_size + 4;
        if self.buf.len() < total {
            return None;
        }

        let tag_type = self.buf[0] & 0x1f;
        // 时间戳是 3 字节小端序拼 1 字节高位扩展。
        let timestamp = ((self.buf[7] as u32) << 24)
            | ((self.buf[4] as u32) << 16)
            | ((self.buf[5] as u32) << 8)
            | (self.buf[6] as u32);

        let (is_keyframe, is_sequence_header) = if data_size >= 2 {
            let first = self.buf[11];
            let second = self.buf[12];
            match tag_type {
                TAG_TYPE_VIDEO => (first >> 4 == 1, second == 0),
                TAG_TYPE_AUDIO => (false, second == 0),
                _ => (false, false),
            }
        } else {
            (false, false)
        };

        let raw = self.buf.split_to(total).freeze();
        Some(FlvTag { raw, tag_type, timestamp, is_keyframe, is_sequence_header })
    }
}

/// 记录已转发到的时间轴位置，用于在接续时丢弃新流回吐的重复 tag。
/// 音视频分开记录，避免交错导致误丢。
#[derive(Default)]
pub struct Timeline {
    last_video_ts: Option<u32>,
    last_audio_ts: Option<u32>,
}

impl Timeline {
    pub fn observe(&mut self, tag: &FlvTag) {
        match tag.tag_type {
            TAG_TYPE_VIDEO => self.last_video_ts = Some(tag.timestamp),
            TAG_TYPE_AUDIO => self.last_audio_ts = Some(tag.timestamp),
            _ => {}
        }
    }

    /// 新流的 tag 是否已经越过旧流转发到的位置。
    pub fn is_ahead(&self, tag: &FlvTag) -> bool {
        let last = match tag.tag_type {
            TAG_TYPE_VIDEO => self.last_video_ts,
            TAG_TYPE_AUDIO => self.last_audio_ts,
            _ => None,
        };
        match last {
            Some(prev) => tag.timestamp > prev,
            None => true,
        }
    }

    pub fn last_video(&self) -> Option<u32> {
        self.last_video_ts
    }

    pub fn last_audio(&self) -> Option<u32> {
        self.last_audio_ts
    }

    /// 在切换点处把视频时间轴推进到 cut，使新段从 cut 开始的 tag 不会被当成
    /// 「已转发过」而误丢（也保证后续 CDN 回吐的重复帧仍会被丢掉）。
    /// 无缝切换之后一次性对齐音视频位置到「已经转发到客户端」的地方。
    pub fn set_positions(&mut self, video_ts: u32, audio_ts: u32) {
        self.last_video_ts = Some(self.last_video_ts.map_or(video_ts, |p| p.max(video_ts)));
        self.last_audio_ts = Some(self.last_audio_ts.map_or(audio_ts, |p| p.max(audio_ts)));
    }

    pub fn set_last_video(&mut self, ts: u32) {
        self.last_video_ts = Some(match self.last_video_ts {
            Some(prev) => prev.max(ts),
            None => ts,
        });
    }
}

/// 一条上游流段的读取状态。
pub struct Segment {
    pub started_at: Instant,
    /// 是否为接续段（首段原样转发，接续段需要按 tag 裁剪）。
    pub continuation: bool,
    /// 接续段在遇到第一个可用关键帧之前不转发任何内容。
    pub waiting_for_keyframe: bool,
    /// 本段上游的硬性寿命（斗鱼 300s / 虎牙 180s），决定预取时刻。
    pub ttl: Duration,
}

impl Segment {
    pub fn new(continuation: bool) -> Self {
        Self::new_with_preage(continuation, Duration::ZERO)
    }

    /// 新段的连接可能在切换前就已经活了 `preage`（后台中继提前建连），
    /// 预取时刻必须把这段年龄算进去，否则第二次续流会等到旧连接已经 EOF
    /// 才开始建连 —— 那 1 秒多的空档就是「转圈」。
    pub fn new_with_preage(continuation: bool, preage: Duration) -> Self {
        let started_at = Instant::now().checked_sub(preage).unwrap_or_else(Instant::now);
        Self { started_at, continuation, waiting_for_keyframe: continuation, ttl: STREAM_TTL }
    }

    pub fn with_ttl(mut self, ttl: Duration) -> Self {
        self.ttl = ttl;
        self
    }

    /// 当前段已经跑了多久（日志/诊断用）。
    pub fn elapsed(&self) -> Duration {
        self.started_at.elapsed()
    }

    pub fn should_prefetch(&self) -> bool {
        self.started_at.elapsed() + RENEW_LEAD >= self.ttl
    }
}

pub type UpstreamBody =
    std::pin::Pin<Box<dyn futures_util::Stream<Item = reqwest::Result<Bytes>> + Send>>;

/// 上游段类型别名，便于在 proxy.rs 中命名。
pub type BoxedBytesStream = UpstreamBody;

/// 重新取流：重新签名 + 建连，返回可直接读取的字节流。
/// 预取与兜底重连共用。
/// URL 的转码变体签名：斗鱼同一房间可能下发 30fps/60fps 等不同变体
/// （URL 上的 `_4000` 后缀是可见信号），不同变体的 H.264 参考链互不兼容。
pub fn url_variant_sig(url: &str) -> u8 {
    u8::from(url.contains("_4000"))
}

pub async fn acquire_douyu_stream(
    ctx: &StreamRenewContext,
    client: &Client,
) -> Result<(UpstreamBody, String), String> {
    acquire_douyu_stream_variant(ctx, client, None).await
}

/// 虎牙无缝续流：在当前生效线路上重签（不换线）+ 建连。签名年龄戳同步刷新，
/// 避免静默看门狗/换线判定把刚续上的流误判成过期。
pub async fn acquire_huya_stream(
    ctx: &StreamRenewContext,
    client: &Client,
) -> Result<(UpstreamBody, String), String> {
    let fh = ctx.follow_http.as_ref().ok_or_else(|| "huya: no follow http client".to_string())?;
    let quality = if ctx.quality.is_empty() { None } else { Some(ctx.quality.as_str()) };
    let url = crate::platforms::huya::stream_url::fetch_huya_flv_url(
        fh, &ctx.room_id, quality, ctx.line.as_deref(),
    )
    .await
    .map_err(|e| format!("重新取流失败: {}", e))?;
    let response = crate::proxy::build_upstream_request(client, &url)
        .send()
        .await
        .map_err(|e| format!("连接上游失败: {}", e))?;
    if !response.status().is_success() {
        return Err(format!("上游返回 {}", response.status()));
    }
    crate::proxy::note_huya_sign_now();
    Ok((Box::pin(response.bytes_stream()), url))
}

/// `want_variant`：期望的变体签名。服务端偶尔会下发与当前播放不同的变体，
/// 重试几次取流通常能拿回同变体直链；实在拿不到就用最后一次的结果
/// （调用方会做兼容性判定，不兼容则走硬重同步）。
pub async fn acquire_douyu_stream_variant(
    ctx: &StreamRenewContext,
    client: &Client,
    want_variant: Option<u8>,
) -> Result<(UpstreamBody, String), String> {
    let mut last_url = String::new();
    let mut last_body: Option<UpstreamBody> = None;
    for attempt in 0..3 {
        let url = crate::platforms::douyu::get_stream_url_with_quality(
            &ctx.room_id,
            &ctx.quality,
            ctx.line.as_deref(),
        )
        .await
        .map_err(|e| format!("重新取流失败: {}", e))?;
        let ok = want_variant.map_or(true, |w| w == url_variant_sig(&url));
        let response = crate::proxy::build_upstream_request(client, &url)
            .send()
            .await
            .map_err(|e| format!("连接上游失败: {}", e))?;
        if !response.status().is_success() {
            return Err(format!("上游返回 {}", response.status()));
        }
        last_url = url.clone();
        last_body = Some(Box::pin(response.bytes_stream()));
        if ok || attempt == 2 {
            if !ok {
                eprintln!("[flv_relay] variant mismatch after 3 signs (want {:?}, got {})", want_variant, url_variant_sig(&url));
            }
            return Ok((last_body.take().unwrap(), last_url));
        }
        // 变体不符：丢掉这条连接再签一次。
    }
    Ok((last_body.unwrap(), last_url))
}


/// H.264 SPS 的「解码身份」：profile/compat/level + 分辨率。
/// xgplayer 的 MSE init segment 只在 `codec字符串/宽/高` 变化时才重建
/// （buffer-service 的 initSegmentId），身份相同的配置变更（PPS 内部差异等）
/// 播放器无法自愈 -> 必须由代理换线；身份不同的变更播放器能原生消化 ->
/// 只需把新序列头带内转发，零打断。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpsIdentity {
    pub profile: u8,
    pub constraint: u8,
    pub level: u8,
    pub width: u32,
    pub height: u32,
}

struct BitReader<'a> {
    b: &'a [u8],
    pos: usize,
}

impl<'a> BitReader<'a> {
    fn new(b: &'a [u8]) -> Self {
        Self { b, pos: 0 }
    }
    fn bit(&mut self) -> Option<u32> {
        let byte = *self.b.get(self.pos >> 3)?;
        let v = ((byte >> (7 - (self.pos & 7))) & 1) as u32;
        self.pos += 1;
        Some(v)
    }
    fn u(&mut self, n: usize) -> Option<u32> {
        let mut v = 0u32;
        for _ in 0..n {
            v = (v << 1) | self.bit()?;
        }
        Some(v)
    }
    fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0u32;
        while self.bit()? == 0 {
            zeros += 1;
            if zeros > 32 {
                return None;
            }
        }
        Some((1 << zeros) - 1 + self.u(zeros as usize)?)
    }
    fn se(&mut self) -> Option<i64> {
        let v = self.ue()? as i64;
        Some(if v % 2 == 1 { (v + 1) / 2 } else { -(v / 2) })
    }
}

fn ebsp_to_sbsp(b: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if i + 2 < b.len() && b[i] == 0 && b[i + 1] == 0 && b[i + 2] == 3 {
            out.push(b[i]);
            out.push(b[i + 1]);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    out
}

/// 从 AVCDecoderConfigurationRecord（FLV 视频序列头 body）解析 SPS 身份。
/// body 布局：[0]=0x17 [1]=0x00 [2..5]=cts [5]=configVer [6]=profile [7]=compat
/// [8]=level [9]=lenSize [10]=spsCount [11..13]=spsLen [13..]=sps(NAL)
pub fn sps_identity_from_seq_header(body: &[u8]) -> Option<SpsIdentity> {
    if body.len() < 13 || body[1] != 0x00 {
        return None;
    }
    let profile = body[6];
    let constraint = body[7];
    let level = body[8];
    let sps_count = (body[10] & 0x1f) as usize;
    let mut i = 11usize;
    if sps_count == 0 || i + 2 > body.len() {
        return None;
    }
    let len = ((body[i] as usize) << 8) | body[i + 1] as usize;
    i += 2;
    let nal = body.get(i..i + len)?;
    if nal.is_empty() || nal[0] & 0x1f != 7 {
        return None;
    }
    let sps = ebsp_to_sbsp(&nal[1..]);
    let mut br = BitReader::new(&sps);
    br.u(8)?; // profile_idc (already known)
    br.u(8)?; // constraint
    br.u(8)?; // level
    br.ue()?; // sps_id
    let chroma_high = matches!(profile, 100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134);
    let mut chroma = 1u32;
    if chroma_high {
        chroma = br.ue()?;
        if chroma == 3 {
            br.bit()?;
        }
        br.ue()?;
        br.ue()?;
        br.bit()?;
        if br.bit()? == 1 {
            let n = if chroma != 3 { 8 } else { 12 };
            for k in 0..n {
                if br.bit()? == 1 {
                    // scaling_list: 16 or 64 delta scales
                    let size = if k < 6 { 16 } else { 64 };
                    let mut last = 8i64;
                    for _ in 0..size {
                        let delta = br.se()?;
                        let next = (last + delta) & 0xff;
                        if next != 0 {
                            last = next;
                        }
                    }
                }
            }
        }
    }
    br.ue()?; // log2_max_frame_num_minus4
    let poc = br.ue()?;
    if poc == 0 {
        br.ue()?;
    } else if poc == 1 {
        br.bit()?;
        br.se()?;
        br.se()?;
        let n = br.ue()?;
        for _ in 0..n {
            br.se()?;
        }
    }
    br.ue()?; // max_num_ref_frames
    br.bit()?; // gaps
    let pw = br.ue()?; // pic_width_in_mbs_minus1
    let ph = br.ue()?; // pic_height_in_map_units_minus1
    let frame_mbs_only = br.bit()?;
    if frame_mbs_only == 0 {
        br.bit()?;
    }
    br.bit()?; // direct_8x8
    let (mut width, mut height) = ((pw + 1) * 16, (2 - frame_mbs_only) * (ph + 1) * 16);
    if br.bit()? == 1 {
        // frame_cropping
        let cl = br.ue()?;
        let cr = br.ue()?;
        let ct = br.ue()?;
        let cb = br.ue()?;
        let sub_wc = if chroma == 1 || chroma == 2 { 2 } else { 1 };
        let sub_hc = if chroma == 1 { 2 } else { 1 };
        let crop_x = sub_wc;
        let crop_y = sub_hc * (2 - frame_mbs_only);
        width = width.saturating_sub((cl + cr) * crop_x);
        height = height.saturating_sub((ct + cb) * crop_y);
    }
    Some(SpsIdentity { profile, constraint, level, width, height })
}

/// 一条「正在被后台任务持续读取」的新上游连接。
///
/// 实测事实：斗鱼新开的直链从 CDN 边缘缓存的某个关键帧开始，和旧连接几乎
/// 并排推进（差 0~1s）。切换采用「IDR 对齐切割」：记下中继的下一个关键帧 K，
/// 旧流发布到 K+余量 时切到新流，K 这个 IDR 由旧流队列送达、其后内容由新流
/// 接续 —— 解码器参考链在 K 处重置，时间轴无缺口、无重复。
/// 若两条连接编码变体不同（帧率/序列头不一致，参考链互不兼容），则不做拼接，
/// 改走硬重同步（客户端带 primer 重连）。
///
/// `poll()` 非阻塞地把中继通道里已到的字节搬进本地缓冲，并顺带解析时间戳 /
/// 关键帧 / 序列头 / 帧率指纹，供 pump 决策。
pub struct StagedSegment {
    /// 新直链，需要写回 store（投屏/handler 才能看到最新地址）。
    pub url: String,
    /// 后台中继通道：切换前排空积压，切换后继续从这里读。
    pub body: SourceBody,
    /// 中继开始的时间（含重新签名 + 建连）：既是日志用的连接年龄，
    /// 也是下一段预取时刻的计算基准。
    pub relay_started_at: Instant,
    /// pump 接手后置 true：此后这条连接就是直播本流，积压上限必须失效。
    pub consumed: std::sync::Arc<std::sync::atomic::AtomicBool>,
    buffered: BytesMut,
    parsed: usize,
    peek: FlvDemuxer,
    video_ts: Option<u32>,
    audio_ts: Option<u32>,
    /// 新连接的视频/音频序列头（用于判断与旧连接是否同一编码变体）。
    pub video_seq: Option<Bytes>,
    pub audio_seq: Option<Bytes>,
    /// 新连接相邻视频帧的时间戳间隔（帧率指纹：30fps≈33ms / 60fps≈17ms）。
    pub last_video_delta: u32,
    prev_video_ts: Option<u32>,
    /// 已解析到的视频关键帧时间戳（供 pump 选择 IDR 对齐的切换点）。
    keyframes: Vec<u32>,
    /// 中继任务已经结束（上游断开或积压上限）且通道已排空。
    done: bool,
}

impl StagedSegment {
    pub fn new(url: String, body: SourceBody, relay_started_at: Instant) -> Self {
        Self {
            url,
            body,
            relay_started_at,
            consumed: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            buffered: BytesMut::new(),
            parsed: 0,
            peek: FlvDemuxer::default(),
            video_ts: None,
            audio_ts: None,
            video_seq: None,
            audio_seq: None,
            last_video_delta: 0,
            prev_video_ts: None,
            keyframes: Vec::new(),
            done: false,
        }
    }

    /// 中继是否已经结束（且积压已排空）：pump 据此丢弃这条废连接、重新预取。
    pub fn is_done(&self) -> bool {
        self.done
    }

    /// 非阻塞搬运 + 增量解析。可以在 pump 每个 chunk 上调用（只解析新增部分）。
    pub fn poll(&mut self) {
        if let SourceBody::Chan(rx) = &mut self.body {
            while let Ok(b) = rx.try_recv() {
                self.buffered.extend_from_slice(&b);
                if self.buffered.len() > MAX_PENDING_BUFFER {
                    break;
                }
            }
            // 必须在排空之后再判定：sender 掉线时通道里可能还有数据。
            if rx.is_closed() {
                self.done = true;
            }
        }
        if self.buffered.len() <= self.parsed {
            return;
        }
        let tail: Vec<u8> = self.buffered[self.parsed..].to_vec();
        self.parsed = self.buffered.len();
        self.peek.push(&tail);
        self.peek.take_header();
        while let Some(tag) = self.peek.next_tag() {
            match tag.tag_type {
                TAG_TYPE_VIDEO => {
                    if tag.is_sequence_header && self.video_seq.is_none() {
                        self.video_seq = Some(tag.raw.clone());
                    }
                    if let Some(prev) = self.prev_video_ts {
                        // 只认帧级间隔（<=500ms）：连接建立时的回吐跳变（几秒~几小时）
                        // 不是帧率，混进来会把帧率指纹毁掉。
                        let d = tag.timestamp.saturating_sub(prev);
                        if d > 0 && d <= 500 {
                            self.last_video_delta = d;
                        }
                    }
                    self.prev_video_ts = Some(tag.timestamp);
                    self.video_ts = Some(self.video_ts.map_or(tag.timestamp, |v| v.max(tag.timestamp)));
                    if tag.is_keyframe && self.keyframes.len() < 512 {
                        self.keyframes.push(tag.timestamp);
                    }
                }
                TAG_TYPE_AUDIO => {
                    if tag.is_sequence_header && self.audio_seq.is_none() {
                        self.audio_seq = Some(tag.raw.clone());
                    }
                    self.audio_ts = Some(self.audio_ts.map_or(tag.timestamp, |a| a.max(tag.timestamp)));
                }
                _ => {}
            }
        }
    }

    /// 新连接目前已推进到的视频/音频时间戳（None = 还没有完整 tag）。
    pub fn video_ts(&self) -> Option<u32> {
        self.video_ts
    }

    /// 最近解析到的视频关键帧时间戳。
    pub fn last_keyframe(&self) -> Option<u32> {
        self.keyframes.last().copied()
    }

    /// 已解析到的关键帧列表（诊断用，最多 8 个）。
    pub fn keyframes_dbg(&self) -> Vec<u32> {
        self.keyframes.iter().rev().take(8).rev().copied().collect()
    }

    /// 第一个严格超前于 `after` 的视频关键帧时间戳（IDR 对齐切换点）。
    pub fn first_keyframe_after(&self, after: u32) -> Option<u32> {
        self.keyframes.iter().copied().find(|ts| *ts > after)
    }
    pub fn audio_ts(&self) -> Option<u32> {
        self.audio_ts
    }

    /// 取走已积压的全部字节（切换瞬间用；pump 会用自己的 demuxer 重新按 tag 去重）。
    pub fn take_buffered(&mut self) -> Bytes {
        self.parsed = 0;
        std::mem::take(&mut self.buffered).freeze()
    }
}

/// 上游字节的两种来源：首段直接读 HTTP 响应；续流段读后台中继通道。
pub enum SourceBody {
    Http(UpstreamBody),
    Chan(tokio::sync::mpsc::UnboundedReceiver<Bytes>),
}

impl SourceBody {
    /// 取下一块上游字节；通道关闭/上游结束返回 None。
    pub async fn next_chunk(&mut self) -> Option<Bytes> {
        match self {
            SourceBody::Http(b) => match b.next().await {
                Some(Ok(c)) => Some(c),
                Some(Err(e)) => {
                    eprintln!("[flv_relay] upstream chunk error: {}", e);
                    None
                }
                None => None,
            },
            SourceBody::Chan(rx) => rx.recv().await,
        }
    }

    /// 非阻塞排空当前已积压的字节（切换瞬间使用）。
    pub fn drain_available(&mut self) -> Bytes {
        let SourceBody::Chan(rx) = self else { return Bytes::new() };
        let mut out = BytesMut::new();
        while let Ok(b) = rx.try_recv() {
            out.extend_from_slice(&b);
            if out.len() > MAX_PENDING_BUFFER {
                break;
            }
        }
        out.freeze()
    }
}

/// pump 迟迟不切换时（例如房间已切走），中继最多积压这么多字节后就自己停下。
/// 注意：**切换之后这条连接就是直播本流**，这两个上限自动失效（consumed 标记），
/// 否则会把正在看的流每十几秒掐断一次 —— 之前实测就是这样，表现为反复重签、
/// 带宽翻倍、每次切换都要重吃一段 CDN 回吐缓冲。
pub const RELAY_CAP_BYTES: usize = 48 * 1024 * 1024;
/// 中继未被接手时的最长存活时间，兜底防止任务泄漏 / 内存无上界。
pub const RELAY_CAP_SECS: u64 = 120;

/// 测试缝：单测里把中继直连到本地 mock CDN（跳过斗鱼签名网络链路）。
/// 生产构建恒为 None，不影响取流路径。
#[cfg(test)]
pub(crate) static TEST_RELAY_URL: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

pub(crate) fn test_relay_active() -> bool {
    #[cfg(test)]
    {
        TEST_RELAY_URL.lock().unwrap().is_some()
    }
    #[cfg(not(test))]
    {
        false
    }
}

fn test_relay_url_override() -> Option<String> {
    #[cfg(test)]
    {
        TEST_RELAY_URL.lock().unwrap().clone()
    }
    #[cfg(not(test))]
    {
        None
    }
}

/// 建立新连接并启动后台中继。返回即可用（通道里会陆续积压字节）。
pub async fn open_staged_relay(
    ctx: &StreamRenewContext,
    client: &Client,
    want_variant: Option<u8>,
) -> Result<StagedSegment, String> {
    // 连接年龄从这里算起（含重新签名 + 建连），pump 切换时用它推算下一次预取时刻。
    let started = Instant::now();
    let (body, url) = match test_relay_url_override() {
        Some(u) => {
            let response = crate::proxy::build_upstream_request(client, &u)
                .send()
                .await
                .map_err(|e| format!("连接上游失败: {}", e))?;
            if !response.status().is_success() {
                return Err(format!("上游返回 {}", response.status()));
            }
            (Box::pin(response.bytes_stream()) as UpstreamBody, u)
        }
        None => match ctx.platform.as_str() {
            "huya" => acquire_huya_stream(ctx, client).await?,
            _ => acquire_douyu_stream_variant(ctx, client, want_variant).await?,
        },
    };
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let consumed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let consumed_task = consumed.clone();
    tokio::spawn(async move {
        let mut body = body;
        let mut relayed = 0usize;
        loop {
            // 未被 pump 接手前限制积压（防止白烧带宽/内存）；一旦接手，
            // 这条连接就是直播本流，只跟着上游走，直到它自然结束。
            if !consumed_task.load(std::sync::atomic::Ordering::Relaxed)
                && (started.elapsed() >= Duration::from_secs(RELAY_CAP_SECS)
                    || relayed >= RELAY_CAP_BYTES)
            {
                break;
            }
            match body.next().await {
                Some(Ok(chunk)) => {
                    relayed += chunk.len();
                    // 通道被接收端丢弃（pump 放弃续流/房间切换）时 send 失败，任务自然退出。
                    if tx.send(chunk).is_err() {
                        break;
                    }
                }
                Some(Err(e)) => {
                    eprintln!("[flv_relay] relay upstream error after {} bytes: {}", relayed, e);
                    break;
                }
                None => break,
            }
        }
        // 关闭发送端：pump 排空积压后 recv 会得到 None，按 EOF 处理。
        drop(tx);
    });
    let mut st = StagedSegment::new(url, SourceBody::Chan(rx), started);
    st.consumed = consumed;
    Ok(st)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 拼出一个最小 FLV tag：11 字节头 + data + 4 字节 PreviousTagSize。
    fn make_tag(tag_type: u8, timestamp: u32, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.push(tag_type);
        let size = data.len() as u32;
        out.extend_from_slice(&size.to_be_bytes()[1..]);
        out.extend_from_slice(&timestamp.to_be_bytes()[1..]);
        out.push((timestamp >> 24) as u8);
        out.extend_from_slice(&[0, 0, 0]);
        out.extend_from_slice(data);
        out.extend_from_slice(&(11 + size).to_be_bytes());
        out
    }

    fn flv_file_header() -> Vec<u8> {
        let mut h = b"FLV\x01\x05".to_vec();
        h.extend_from_slice(&9u32.to_be_bytes()); // dataOffset = 9
        h.extend_from_slice(&0u32.to_be_bytes()); // PreviousTagSize0
        h
    }

    /// Demuxer must emit the file header once, then whole tags, and handle tags
    /// split arbitrarily across chunk boundaries.
    #[test]
    fn demuxer_parses_header_then_whole_tags_across_chunks() {
        let mut bytes = flv_file_header();
        bytes.extend_from_slice(&make_tag(TAG_TYPE_SCRIPT, 0, b"\x02\x00\x0aonMetaData"));
        bytes.extend_from_slice(&make_tag(TAG_TYPE_VIDEO, 0, &[0x17, 0x00, 0, 0, 0, 1, 2]));
        bytes.extend_from_slice(&make_tag(TAG_TYPE_VIDEO, 1000, &[0x17, 0x01, 0, 0x03, 0xe8, 9, 9]));
        bytes.extend_from_slice(&make_tag(TAG_TYPE_AUDIO, 1010, &[0xAF, 0x01, 7, 7]));

        let mut demux = FlvDemuxer::default();
        let mut tags = Vec::new();
        // Feed 5 bytes at a time so nearly every tag straddles a boundary.
        for chunk in bytes.chunks(5) {
            demux.push(chunk);
            while let Some(t) = demux.next_tag() {
                tags.push(t);
            }
        }
        assert_eq!(tags.len(), 4, "expected script + vseq + keyframe + audio");
        assert_eq!(tags[0].tag_type, TAG_TYPE_SCRIPT);
        assert!(tags[1].is_sequence_header, "0x17/0x00 is the AVC sequence header");
        assert!(tags[2].is_keyframe && !tags[2].is_sequence_header);
        assert_eq!(tags[2].timestamp, 1000);
        assert_eq!(tags[3].tag_type, TAG_TYPE_AUDIO);
        assert_eq!(tags[3].timestamp, 1010);
        assert!(!demux.is_desynced());
    }

    /// The file header must be consumable separately, and only once.
    #[test]
    fn demuxer_takes_header_once() {
        let mut bytes = flv_file_header();
        bytes.extend_from_slice(&make_tag(TAG_TYPE_VIDEO, 0, &[0x17, 0x01, 0, 0, 0, 1]));
        let mut demux = FlvDemuxer::default();
        demux.push(&bytes);
        let h = demux.take_header().expect("header");
        assert!(h.starts_with(b"FLV"));
        assert_eq!(h.len(), 13);
        assert!(demux.take_header().is_none(), "header must not be returned twice");
        assert!(demux.next_tag().is_some());
    }

    /// Douyu renewal must drop the CDN's back-buffer: a spliced segment replays
    /// a GOP whose timestamps are <= what we already forwarded, which would make
    /// the player see time go backwards (decode error / "重播" prompt).
    #[test]
    fn timeline_rejects_replayed_gop_and_accepts_new_frames() {
        let mut tl = Timeline::default();
        let old1 = tag_from(TAG_TYPE_VIDEO, 290_000, &[0x17, 0x01]);
        let old2 = tag_from(TAG_TYPE_VIDEO, 295_000, &[0x27, 0x01]);
        let old_a = tag_from(TAG_TYPE_AUDIO, 295_500, &[0xAF, 0x01]);
        tl.observe(&old1);
        tl.observe(&old2);
        tl.observe(&old_a);
        assert_eq!(tl.last_video(), Some(295_000));

        // New segment re-sends the tail of the previous GOP: must be dropped.
        assert!(!tl.is_ahead(&tag_from(TAG_TYPE_VIDEO, 292_000, &[0x27, 0x01])));
        assert!(!tl.is_ahead(&tag_from(TAG_TYPE_VIDEO, 295_000, &[0x27, 0x01])));
        // ...and audio is tracked independently.
        assert!(!tl.is_ahead(&tag_from(TAG_TYPE_AUDIO, 294_000, &[0xAF, 0x01])));
        assert!(tl.is_ahead(&tag_from(TAG_TYPE_AUDIO, 296_000, &[0xAF, 0x01])));
        // New video beyond the timeline is accepted.
        assert!(tl.is_ahead(&tag_from(TAG_TYPE_VIDEO, 296_000, &[0x27, 0x01])));
        // Script tags have no timeline entry: always "ahead" (caller drops them).
        assert!(tl.is_ahead(&tag_from(TAG_TYPE_SCRIPT, 0, b"m")));
    }

    fn tag_from(tag_type: u8, timestamp: u32, data: &[u8]) -> FlvTag {
        let raw = make_tag(tag_type, timestamp, data);
        let (is_keyframe, is_sequence_header) = if tag_type == TAG_TYPE_VIDEO && raw.len() > 12 {
            (raw[11] >> 4 == 1, raw[12] == 0)
        } else {
            (false, tag_type == TAG_TYPE_AUDIO && raw.len() > 12 && raw[12] == 0)
        };
        FlvTag {
            raw: Bytes::from(raw),
            tag_type,
            timestamp,
            is_keyframe,
            is_sequence_header,
        }
    }

    /// Prefetch must be scheduled ~5s before the 300s TTL, not after EOF.
    #[test]
    fn segment_prefetches_before_expiry() {
        let seg = Segment::new(false);
        assert!(!seg.should_prefetch(), "brand new segment must not prefetch");
        assert!(!seg.continuation && !seg.waiting_for_keyframe);
        let cont = Segment::new(true);
        assert!(cont.continuation && cont.waiting_for_keyframe,
            "a continuation segment must withhold output until a keyframe");
        assert_eq!(STREAM_TTL, Duration::from_secs(300));
        assert!(RENEW_LEAD < STREAM_TTL);
    }

    /// Non-FLV input must not wedge memory: the desync guard trips so the caller
    /// can stop tracking the timeline (and forward raw bytes instead). A non-FLV
    /// prefix must never be reported as a file header.
    #[test]
    fn demuxer_flags_desync_on_garbage() {
        let mut demux = FlvDemuxer::default();
        demux.push(&vec![0xAA; MAX_PENDING_BUFFER + 1]);
        assert!(demux.is_desynced(), "runaway buffer must be flagged as desynced");
        assert!(demux.take_header().is_none(), "garbage must not yield an FLV header");
        demux.reset();
        assert!(!demux.is_desynced());
        assert!(demux.take_header().is_none());
    }

    /// 中继切换的去重必须保证输出严格递增且不重复。
    /// 实测场景：旧流转发到 v=1_000_033，中继通道里积压的内容从更早的 CDN
    /// 回吐关键帧开始（v=999_000 一带）—— 直接转发会让时间戳倒退
    /// （MSE 拒收 / 播放器停机）。按轨去重后剩下的部分必须无缝接在后面。
    #[test]
    fn relay_drain_dedup_keeps_timestamps_monotonic() {
        fn dedup_track(
            tags: &[(u8, u32)],
            last_video: &mut u32,
            last_audio: &mut u32,
        ) -> Vec<(u8, u32)> {
            let mut kept = Vec::new();
            for &(kind, ts) in tags {
                let dup = match kind {
                    TAG_TYPE_AUDIO => {
                        if ts <= *last_audio { true } else { *last_audio = ts; false }
                    }
                    TAG_TYPE_VIDEO => {
                        if ts <= *last_video { true } else { *last_video = ts; false }
                    }
                    _ => true, // 脚本/序列头只认第一次
                };
                if !dup { kept.push((kind, ts)); }
            }
            kept
        }

        let (mut last_v, mut last_a) = (1_000_033u32, 1_000_010u32);

        // 中继积压内容：CDN 回吐的历史（早于标记，必须全部丢掉）+ 直播沿之后的新内容。
        let mut drained: Vec<(u8, u32)> = Vec::new();
        drained.push((TAG_TYPE_SCRIPT, 0));
        for ts in (999_000..1_000_033).step_by(33) {
            drained.push((TAG_TYPE_VIDEO, ts));
            drained.push((TAG_TYPE_AUDIO, ts + 5));
        }
        for ts in (1_000_033..1_001_200).step_by(33) {
            drained.push((TAG_TYPE_VIDEO, ts));
            drained.push((TAG_TYPE_AUDIO, ts + 5));
        }
        let kept = dedup_track(&drained, &mut last_v, &mut last_a);

        let video: Vec<u32> = kept.iter().filter(|(k, _)| *k == TAG_TYPE_VIDEO).map(|(_, t)| *t).collect();
        let audio: Vec<u32> = kept.iter().filter(|(k, _)| *k == TAG_TYPE_AUDIO).map(|(_, t)| *t).collect();
        assert!(!video.is_empty() && !audio.is_empty(), "relay drain kept nothing -> hole");
        for w in video.windows(2) { assert!(w[1] > w[0], "video went backwards: {} -> {}", w[0], w[1]); }
        for w in audio.windows(2) { assert!(w[1] > w[0], "audio went backwards: {} -> {}", w[0], w[1]); }
        assert!(kept.iter().all(|(k, _)| *k != TAG_TYPE_SCRIPT), "onMetaData must not be replayed");
        assert!(video[0] > 1_000_033, "first kept video must be ahead of the old stream");
        assert_eq!(video[0], 1_000_066, "must resume on the very next frame (no hole)");
        assert_eq!(last_v, *video.last().unwrap());
        assert_eq!(last_a, *audio.last().unwrap());

        // 第二次续流：同样的规则，标记继续推进。
        let drained2: Vec<(u8, u32)> = (last_v.saturating_sub(300)..last_v + 900)
            .step_by(33)
            .flat_map(|ts| [(TAG_TYPE_VIDEO, ts), (TAG_TYPE_AUDIO, ts + 5)])
            .collect();
        let keep2 = dedup_track(&drained2, &mut last_v, &mut last_a);
        let video2: Vec<u32> = keep2.iter().filter(|(k, _)| *k == TAG_TYPE_VIDEO).map(|(_, t)| *t).collect();
        for w in video2.windows(2) { assert!(w[1] > w[0], "second renewal rewound video"); }
        assert!(video2.first().map_or(false, |t| *t > *video.last().unwrap()),
            "second renewal must continue after the first");
    }
}

#[cfg(test)]
mod sps_tests {
    use super::*;

    /// 真实斗鱼原画序列头 tag（1080p60 High，探针实抓 65 字节）：身份必须自洽。
    #[test]
    fn parses_real_douyu_seq_header() {
        let tag: Vec<u8> = vec![
            9, 0, 0, 50, 1, 166, 235, 0, 0, 0, 0, 23, 0, 0, 0, 0, 1, 100, 0, 40, 255, 225, 0, 30,
            103, 100, 0, 40, 172, 82, 20, 7, 128, 34, 126, 89, 168, 8, 8, 10, 0, 0, 3, 0, 2, 0, 0,
            3, 0, 120, 30, 48, 97, 11, 1, 0, 4, 104, 235, 141, 203, 0, 0, 0, 61,
        ];
        let body = &tag[11..tag.len() - 4];
        let id = sps_identity_from_seq_header(body).expect("must parse");
        assert_eq!(id.profile, 0x64);
        assert_eq!(id.level, 0x28);
        assert_eq!((id.width, id.height), (1920, 1080));
    }

    #[test]
    fn rejects_non_seq_header() {
        assert!(sps_identity_from_seq_header(&[0x27, 0x01, 0, 0]).is_none());
        assert!(sps_identity_from_seq_header(&[]).is_none());
    }
}
