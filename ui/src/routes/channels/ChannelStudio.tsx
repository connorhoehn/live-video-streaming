import { useParams } from 'react-router';
import { Studio } from '../Studio';

export function ChannelStudio() {
  const { arn } = useParams();
  return <Studio defaultArn={arn ? decodeURIComponent(arn) : undefined} />;
}
