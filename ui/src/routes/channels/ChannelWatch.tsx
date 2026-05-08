import { useParams } from 'react-router';
import { Watch } from '../Watch';

export function ChannelWatch() {
  const { arn } = useParams();
  return <Watch defaultArn={arn ? decodeURIComponent(arn) : undefined} />;
}
