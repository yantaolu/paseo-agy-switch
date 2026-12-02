import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  cancelAddAccountRpc,
  completeAddAccountRpc,
  startAddAccountRpc,
  type SwitcherState,
} from "../shared/contracts";

type Colors = PluginTheme["colors"];

const RETRYABLE_PREFIX = "输入格式有误：";

interface LoginSession {
  loginId: string;
  url: string;
  expiresAt: string;
}

export function AddAccountModal({
  open,
  colors,
  onClose,
  onAdded,
}: {
  open: boolean;
  colors: Colors;
  onClose: () => void;
  onAdded: (state: SwitcherState, alias: string) => void;
}) {
  const startAdd = useRpc(startAddAccountRpc);
  const completeAdd = useRpc(completeAddAccountRpc);
  const cancelAdd = useRpc(cancelAddAccountRpc);
  const toast = useToast();

  const [session, setSession] = useState<LoginSession | null>(null);
  const [alias, setAlias] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const activeLoginIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    setSession(null);
    setError(null);
    setStarting(true);

    void (async () => {
      try {
        const created = await startAdd({});
        if (disposed) {
          void cancelAdd({ loginId: created.loginId }).catch(() => undefined);
          return;
        }
        activeLoginIdRef.current = created.loginId;
        setSession(created);
      } catch (err) {
        if (!disposed) {
          setError(err instanceof Error ? err.message : "启动 agy 登录失败，请重试。");
        }
      } finally {
        if (!disposed) setStarting(false);
      }
    })();

    return () => {
      disposed = true;
      const pendingId = activeLoginIdRef.current;
      activeLoginIdRef.current = null;
      if (pendingId) {
        void cancelAdd({ loginId: pendingId }).catch(() => undefined);
      }
    };
  }, [open, attempt, startAdd, cancelAdd]);

  const handleClose = () => {
    const pendingId = activeLoginIdRef.current;
    activeLoginIdRef.current = null;
    if (pendingId) {
      void cancelAdd({ loginId: pendingId }).catch(() => undefined);
    }
    setAlias("");
    setCode("");
    setError(null);
    setSession(null);
    onClose();
  };

  const handleSubmit = async () => {
    const loginId = activeLoginIdRef.current;
    const trimmedCode = code.trim();
    if (!loginId || !trimmedCode || submitting) return;

    setSubmitting(true);
    setError(null);
    try {
      const result = await completeAdd({
        loginId,
        code: trimmedCode,
        alias: alias.trim() || undefined,
      });
      activeLoginIdRef.current = null;
      setAlias("");
      setCode("");
      setSession(null);
      onAdded(result.state, result.added.alias);
    } catch (err) {
      const message = err instanceof Error ? err.message : "添加账户失败，请重试。";
      const isRetryable = message.includes(RETRYABLE_PREFIX);
      setError(isRetryable ? message.replace(RETRYABLE_PREFIX, "") : message);
      if (!isRetryable) {
        // 服务端已结束本次 agy 子进程，需重新生成链接
        activeLoginIdRef.current = null;
        setSession(null);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRestart = () => {
    setCode("");
    setError(null);
    setAttempt((n) => n + 1);
  };

  return (
    <Modal
      open={open}
      title="添加 Antigravity 账户"
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleClose();
      }}
    >
      <Modal.Content>
        <View style={{ gap: 14 }}>
          <Text style={{ fontSize: 12, lineHeight: 18, color: colors.foregroundMuted }}>
            通过本地官方 agy OAuth 在隔离临时环境中完成授权，不会影响当前正在使用的账号或对话；添加后仅保存快照，不会自动切号。
          </Text>

          {/* 账户别名（选填） */}
          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
              账户别名（选填）
            </Text>
            <TextInput
              value={alias}
              onChangeText={setAlias}
              editable={!submitting}
              placeholder="留空则默认使用 Google 邮箱前缀"
              placeholderTextColor={colors.foregroundMuted}
              style={{
                height: 34,
                paddingHorizontal: 10,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
                color: colors.foreground,
                fontSize: 12,
              }}
            />
          </View>

          {starting ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8 }}>
              <ActivityIndicator size="small" color={colors.accent} />
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                正在通过本地 agy 生成 Google 官方登录链接...
              </Text>
            </View>
          ) : null}

          {session ? (
            <View style={{ gap: 14 }}>
              {/* 步骤 1：打开或复制官方登录页 */}
              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
                  1. 在浏览器完成 Google 官方登录授权
                </Text>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                  如需登录其他 Google 账号，建议点击「复制链接」粘贴到浏览器无痕窗口打开。
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 2 }}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={submitting}
                    onPress={() => {
                      void openExternalUrl(session.url).catch((err: unknown) => {
                        setError(err instanceof Error ? err.message : "无法打开浏览器，请复制链接手动打开。");
                      });
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      height: 32,
                      paddingHorizontal: 12,
                      borderRadius: 6,
                      backgroundColor: colors.accent,
                    }}
                  >
                    <Icon name="ExternalLink" size={13} color={colors.accentForeground} />
                    <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accentForeground }}>
                      打开 Google 登录页
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    disabled={submitting}
                    onPress={() => {
                      void copyText(session.url)
                        .then(() => toast.show("已复制登录链接", { variant: "info" }))
                        .catch((err: unknown) => {
                          setError(err instanceof Error ? err.message : "复制链接失败");
                        });
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      height: 32,
                      paddingHorizontal: 12,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface1,
                    }}
                  >
                    <Icon name="Copy" size={13} color={colors.foreground} />
                    <Text style={{ fontSize: 12, color: colors.foreground }}>复制链接</Text>
                  </Pressable>
                </View>
              </View>

              {/* 步骤 2：粘贴授权码或回调 URL */}
              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
                  2. 粘贴授权码或回调页面完整链接
                </Text>
                <TextInput
                  value={code}
                  onChangeText={(value) => {
                    setCode(value);
                    if (error) setError(null);
                  }}
                  onSubmitEditing={() => void handleSubmit()}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!submitting}
                  placeholder="粘贴授权码或 https://antigravity.google/... 链接"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    height: 34,
                    paddingHorizontal: 10,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                    color: colors.foreground,
                    fontSize: 12,
                  }}
                />
              </View>
            </View>
          ) : null}

          {error ? (
            <View
              style={{
                padding: 10,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: colors.statusDanger,
                backgroundColor: colors.surface1,
              }}
            >
              <Text style={{ fontSize: 12, color: colors.statusDanger }}>{error}</Text>
            </View>
          ) : null}

          {/* 底部按钮 */}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
            <Pressable
              accessibilityRole="button"
              onPress={handleClose}
              style={{
                height: 32,
                paddingHorizontal: 12,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ fontSize: 12, color: colors.foreground }}>取消</Text>
            </Pressable>

            {!starting && !session ? (
              <Pressable
                accessibilityRole="button"
                onPress={handleRestart}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  height: 32,
                  paddingHorizontal: 12,
                  borderRadius: 6,
                  backgroundColor: colors.accent,
                }}
              >
                <Icon name="RotateCcw" size={13} color={colors.accentForeground} />
                <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accentForeground }}>
                  重新生成链接
                </Text>
              </Pressable>
            ) : null}

            {session ? (
              <Pressable
                accessibilityRole="button"
                disabled={submitting || code.trim().length === 0}
                onPress={() => void handleSubmit()}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  height: 32,
                  paddingHorizontal: 14,
                  borderRadius: 6,
                  backgroundColor: colors.accent,
                  opacity: submitting || code.trim().length === 0 ? 0.45 : 1,
                }}
              >
                {submitting ? (
                  <ActivityIndicator size="small" color={colors.accentForeground} />
                ) : null}
                <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accentForeground }}>
                  {submitting ? "验证中..." : "完成添加"}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
