import type { Route } from "./+types/users.$id";
import { Typography } from "antd";
import { NavButton } from "~/components/ui/NavButton";
import { UserPortfolioReadonly } from "~/components/UserPortfolioReadonly";
import { pageMeta } from "~/domain/seo";
import { getUserDetail } from "~/services/admin-service";
import { getProfitDetail } from "~/services/asset-service";
import { getAppContext } from "~/services/context";

const { Title, Paragraph } = Typography;

export function meta(_: Route.MetaArgs) {
  return pageMeta({ title: "公开组合", path: "/users", index: false });
}

/** 游客也可查看模拟组合，与 admin 详情共用只读盘面。 */
export async function loader({ params, context }: Route.LoaderArgs) {
  const { db } = getAppContext(context);

  const id = Number(params.id);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Response("用户不存在", { status: 404 });
  }

  const detail = await getUserDetail(db, id);
  if (!detail) {
    throw new Response("用户不存在", { status: 404 });
  }

  return { detail, profit: await getProfitDetail(db, id) };
}

export default function PublicUserPortfolio({ loaderData }: Route.ComponentProps) {
  const { detail, profit } = loaderData;

  return (
    <UserPortfolioReadonly
      detail={detail}
      profit={profit}
      visibility="public"
      header={(
        <>
          <div>
            <Title level={3} style={{ marginBottom: 4 }}>
              {detail.user.username}
              {" 的组合"}
            </Title>
            <Paragraph type="secondary" style={{ marginBottom: 0 }}>
              此处展示只读模拟组合。
            </Paragraph>
          </div>
          <NavButton to="/leaderboard">← 返回排行榜</NavButton>
        </>
      )}
    />
  );
}
