import type { Route } from "./+types/register";
import { Alert, Button, Form, Input, Typography } from "antd";
import { Link, redirect, Form as RouterForm, useActionData, useNavigation } from "react-router";
import { AuthShell } from "~/components/ui/AuthShell";
import { pageMeta } from "~/domain/seo";
import { extractRegisterMeta, registerUser } from "~/services/auth";
import { getAppContext } from "~/services/context";
import { getCurrentUser } from "~/services/guard";
import { createLoginSession, sessionCookie } from "~/services/session";

const { Title, Paragraph } = Typography;

export function meta(_: Route.MetaArgs) {
  return pageMeta({
    title: "注册",
    description: "注册即送 500 万模拟本金，用户名 + 密码即可，不要邮箱不要手机号",
    path: "/register",
  });
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const { db } = getAppContext(context);
  const user = await getCurrentUser(request, db);
  if (user)
    throw redirect("/me");
  return null;
}

export async function action({ request, context }: Route.ActionArgs) {
  const { db, env } = getAppContext(context);
  const fd = await request.formData();
  const username = String(fd.get("username") ?? "");
  const password = String(fd.get("password") ?? "");
  const password2 = String(fd.get("password2") ?? "");

  if (password !== password2) {
    return { error: "两次输入的密码不一致" };
  }

  try {
    // 注册来源（IP/UA/国家/城市）随账号落库，事后排查用
    const user = await registerUser(db, env, username, password, extractRegisterMeta(request));
    // 注册即登录，省一步
    const token = await createLoginSession(db, user);
    return redirect("/me", {
      headers: { "Set-Cookie": sessionCookie(token) },
    });
  }
  catch (err) {
    return { error: err instanceof Error ? err.message : "注册失败，请稍后再试" };
  }
}

export default function Register() {
  const actionData = useActionData<typeof action>();
  const nav = useNavigation();
  const submitting = nav.state === "submitting";

  return (
    // 分屏壳（AuthShell）自己管定位与宽度，路由侧只出表单内容
    <AuthShell>
      <Title level={3}>注册</Title>
      <Paragraph type="secondary">
        注册即送
        {" "}
        <strong>500 万元</strong>
        {" "}
        模拟本金，普通用户每日登录还能自动领取签到奖励。
        用真实基金数据练手，亏了不心疼。
      </Paragraph>

      {actionData?.error && (
        <Alert
          type="error"
          message={actionData.error}
          showIcon
          style={{ marginBottom: 16 }}
        />
      )}

      <RouterForm method="post">
        <Form.Item
          label="用户名"
          layout="vertical"
          extra="3-20 位字母、数字、下划线或中文"
          style={{ marginBottom: 16 }}
        >
          <Input name="username" size="large" placeholder="用户名" autoComplete="username" />
        </Form.Item>
        <Form.Item
          label="密码"
          layout="vertical"
          extra="至少 6 位"
          style={{ marginBottom: 16 }}
        >
          <Input.Password
            name="password"
            size="large"
            placeholder="密码"
            autoComplete="new-password"
          />
        </Form.Item>
        <Form.Item label="确认密码" layout="vertical" style={{ marginBottom: 24 }}>
          <Input.Password
            name="password2"
            size="large"
            placeholder="再输一次密码"
            autoComplete="new-password"
          />
        </Form.Item>
        <Button type="primary" htmlType="submit" size="large" block loading={submitting}>
          注册并开盘
        </Button>
      </RouterForm>

      <Paragraph style={{ marginTop: 16, marginBottom: 0, textAlign: "center" }}>
        已有账号？
        <Link to="/login">去登录</Link>
      </Paragraph>
      <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>
        你的模拟持仓、收益、交易记录和定投计划向所有访客公开。
        提示：本站不发邮件，忘记密码需联系管理员重置，请记好密码。
        注册时会记录你的 IP 与浏览器标识（仅用于排查异常注册，不对外展示）。
      </Paragraph>
    </AuthShell>
  );
}
