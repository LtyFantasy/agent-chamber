import ExperienceDetailScene from '../../../scenes/experiences/ExperienceDetailScene';
import { safeExperienceReturnTo } from '../../../lib/experience-routes';

interface ExperiencePageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function Page({ params, searchParams }: ExperiencePageProps) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  return <ExperienceDetailScene key={id.toLowerCase()} id={id.toLowerCase()} returnTo={safeExperienceReturnTo(query.returnTo)} />;
}
