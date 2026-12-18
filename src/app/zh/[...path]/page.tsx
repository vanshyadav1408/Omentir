import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getGuide } from "@/lib/cms";
import { setRequestLocale } from "../../site-locale-request";
import { installZhRendering, zhMetadata } from "../../site-zh-render";
import { matchZhRoute } from "../routes";

type Props = {
  params: Promise<{ path: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

// Nothing is built ahead of time. A Chinese page is rendered on its first
// visit and then cached, like the English CMS pages on the server.
export const dynamicParams = true;

export function generateStaticParams() {
  return [];
}

/** The English page this address shows in Chinese. An address with no such
 *  page (the app, sign-in, a guide that does not exist) goes to the English
 *  address, so a link written for /zh never dead-ends. */
async function resolve(segments: string[]) {
  setRequestLocale("zh");
  installZhRendering();
  const englishPath = `/${segments.join("/")}`;
  const route = matchZhRoute(segments);
  if (!route) redirect(englishPath);
  if (route.route === "[slug]" && !(await getGuide(route.params.slug!))) redirect(englishPath);
  return { englishPath, route, page: await route.load() };
}

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { englishPath, route, page } = await resolve((await params).path);
  const props = { params: Promise.resolve(route.params), searchParams };
  const metadata = page.generateMetadata ? await page.generateMetadata(props) : (page.metadata ?? {});
  return zhMetadata(metadata, englishPath);
}

export default async function ZhPage({ params, searchParams }: Props) {
  const { route, page } = await resolve((await params).path);
  const Page = page.default;
  return <Page params={Promise.resolve(route.params)} searchParams={searchParams} />;
}
