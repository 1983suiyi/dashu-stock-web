#!/usr/bin/env bash
#
# ECS 服务器 SSH 加固脚本（仅密钥登录 + 禁 root 密码登录 + fail2ban 防爆破）
#
# 前提：阿里云安全组入方向已「允许 SSH(22)」（来源可暂为 0.0.0.0/0）。
#       本脚本不改安全组，只做服务器侧加固。
#
# 用法（在服务器上以 root 执行）：
#   sudo bash server-hardening.sh             # 执行加固
#   sudo bash server-hardening.sh --check      # 只检查现状，不改动
#   sudo bash server-hardening.sh --rollback    # 回滚到最近一次加固前
#   sudo bash server-hardening.sh --force       # 缺少公钥时仍强制继续（不推荐）
#
set -euo pipefail

BACKUP_PREFIX="/root/ssh-hardening-backup"
DROPIN="/etc/ssh/sshd_config.d/99-hardening.conf"
MARK="$(date +%Y%m%d-%H%M%S)"
MODE="harden"
FORCE=0
PM="none"

log()  { printf '\033[32m[+]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[!]\033[0m %s\n' "$*"; }
err()  { printf '\033[31m[x]\033[0m %s\n' "$*" >&2; }

usage() {
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
}

need_root() {
  if [ "$(id -u)" -ne 0 ]; then err "请用 root 或 sudo 执行本脚本"; exit 1; fi
}

detect_pm() {
  if command -v apt-get >/dev/null 2>&1; then PM="apt"
  elif command -v dnf >/dev/null 2>&1; then PM="dnf"
  elif command -v yum >/dev/null 2>&1; then PM="yum"
  else PM="none"; fi
}

sshd_reload() {
  if command -v systemctl >/dev/null 2>&1; then
    systemctl reload sshd 2>/dev/null || systemctl reload ssh 2>/dev/null \
      || systemctl restart sshd 2>/dev/null || systemctl restart ssh 2>/dev/null || true
  else
    service sshd reload 2>/dev/null || service ssh reload 2>/dev/null || true
  fi
}

# 检查是否存在公钥；缺公钥时禁用密码登录会把自己锁死
check_keys() {
  local found=0
  for f in /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys; do
    if [ -s "$f" ]; then
      found=$((found + 1))
      log "找到公钥: $f （$(grep -c '^ssh-' "$f" 2>/dev/null || echo 0) 个）"
    fi
  done
  if [ "$found" -eq 0 ]; then
    err "未发现任何 authorized_keys 公钥。此时禁用密码登录将导致你无法再登录！"
    err "请先把你的公钥写入对应用户的 ~/.ssh/authorized_keys，再重跑本脚本。"
    return 1
  fi
  return 0
}

do_check() {
  need_root
  log "已生效的 SSH 关键配置（sshd -T）："
  sshd -T 2>/dev/null | grep -iE '^(passwordauthentication|permitrootlogin|pubkeyauthentication|kbdinteractiveauthentication|challengeresponseauthentication|maxauthtries|port)\b' \
    || warn "sshd -T 不可用（可能缺少主机密钥）"
  log "公钥检查："
  check_keys || true
  if command -v fail2ban-client >/dev/null 2>&1; then
    log "fail2ban 状态：$(systemctl is-active fail2ban 2>/dev/null || echo unknown)"
    fail2ban-client status sshd 2>/dev/null || true
  else
    warn "fail2ban 未安装"
  fi
}

install_fail2ban() {
  if ! command -v fail2ban-client >/dev/null 2>&1; then
    log "安装 fail2ban（包管理器：$PM）"
    case "$PM" in
      apt) apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y fail2ban ;;
      dnf) dnf install -y epel-release 2>/dev/null || true; dnf install -y fail2ban ;;
      yum) yum install -y epel-release 2>/dev/null || true; yum install -y fail2ban ;;
      *)   warn "未知包管理器，请手动安装 fail2ban"; return 0 ;;
    esac
  fi
  mkdir -p /etc/fail2ban/jail.d
  cat > /etc/fail2ban/jail.d/sshd.local <<'EOF'
[sshd]
enabled = true
port = ssh
maxretry = 5
findtime = 10m
bantime = 1h
EOF
  systemctl enable fail2ban 2>/dev/null || true
  systemctl restart fail2ban 2>/dev/null || service fail2ban restart 2>/dev/null || true
  log "fail2ban 已启用：10 分钟内失败 5 次，封禁 1 小时。"
}

restore_from() {
  local dir="$1"
  cp -a "$dir/sshd_config" /etc/ssh/sshd_config
  if [ -d "$dir/sshd_config.d" ]; then
    rm -rf /etc/ssh/sshd_config.d
    cp -a "$dir/sshd_config.d" /etc/ssh/sshd_config.d
  fi
}

do_harden() {
  need_root
  detect_pm
  log "包管理器：$PM"

  local backup_dir="${BACKUP_PREFIX}-${MARK}"
  log "备份当前配置到 $backup_dir"
  mkdir -p "$backup_dir"
  cp -a /etc/ssh/sshd_config "$backup_dir/"
  if [ -d /etc/ssh/sshd_config.d ]; then cp -a /etc/ssh/sshd_config.d "$backup_dir/"; fi

  if ! check_keys; then
    if [ "$FORCE" -ne 1 ]; then
      err "已中止。请先配置公钥，确认无误后重跑；确需跳过请加 --force。"
      exit 1
    fi
    warn "--force：忽略「缺少公钥」的警告，继续执行。"
  fi

  mkdir -p /etc/ssh/sshd_config.d
  if ! grep -qE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/\*\.conf' /etc/ssh/sshd_config; then
    warn "主配置未 include drop-in 目录，正在文件顶部插入 Include 行"
    sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' /etc/ssh/sshd_config
  fi

  log "写入加固配置 $DROPIN"
  cat > "$DROPIN" <<'EOF'
# 由 server-hardening.sh 生成：仅密钥登录 + 禁 root 密码登录
PubkeyAuthentication yes
PasswordAuthentication no
PermitRootLogin prohibit-password
ChallengeResponseAuthentication no
KbdInteractiveAuthentication no
UsePAM yes
MaxAuthTries 3
LoginGraceTime 30
ClientAliveInterval 300
ClientAliveCountMax 2
EOF

  log "校验配置语法（sshd -t）"
  if ! sshd -t; then
    err "语法校验失败，自动回滚。"
    restore_from "$backup_dir"
    sshd_reload || true
    exit 1
  fi

  sshd_reload
  log "SSH 加固配置已生效。"

  install_fail2ban

  cat <<EOF

==================== 下一步（重要）====================
1) 先【不要关闭当前 SSH 窗口】，另开一个新终端验证能否登录：
      ssh <你的用户名>@<服务器公网IP>
   能登进来 → 加固成功；登不进来 → 回到当前窗口执行：
      sudo bash $0 --rollback
2) 验证无误后，再关闭旧的 SSH 窗口。
3) 兜底通道：阿里云控制台 → 实例 → 远程连接 → Workbench/VNC
   （走云助手，不依赖 22 端口）。
4) 备份位置：$backup_dir
======================================================
EOF
}

do_rollback() {
  need_root
  local latest
  latest="$(ls -1dt "${BACKUP_PREFIX}"-* 2>/dev/null | head -n1 || true)"
  if [ -z "$latest" ]; then err "未找到备份（${BACKUP_PREFIX}-*）"; exit 1; fi
  log "从 $latest 回滚 SSH 配置"
  restore_from "$latest"
  if sshd -t; then sshd_reload; log "已回滚并重载 SSH。"; else err "回滚后语法仍异常，请手动检查"; exit 1; fi
  warn "如需一并关闭 fail2ban：systemctl disable --now fail2ban"
}

for arg in "$@"; do
  case "$arg" in
    --check)    MODE="check" ;;
    --rollback) MODE="rollback" ;;
    --force)    FORCE=1 ;;
    -h|--help)  usage; exit 0 ;;
    *) err "未知参数：$arg"; usage; exit 1 ;;
  esac
done

case "$MODE" in
  check)    do_check ;;
  rollback) do_rollback ;;
  harden)   do_harden ;;
esac
