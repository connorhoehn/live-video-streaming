'use strict';

// Follow/subscribe service (hub#1218).
// Redis keys:
//   follows:<userId>   SET  — userIds this person follows
//   followers:<userId> SET  — userIds who follow this person
//   follow:<a>:<b>     STRING '1' — presence key for O(1) check

class FollowService {
  constructor({ redisMesh }) {
    this.redisMesh = redisMesh;
  }

  get client() { return this.redisMesh && this.redisMesh.client; }

  async follow(followerId, targetId) {
    if (!this.client) return false;
    if (followerId === targetId) throw Object.assign(new Error('cannot follow yourself'), { code: 'SELF_FOLLOW' });
    const already = await this.client.get(`follow:${followerId}:${targetId}`);
    if (already) return false; // idempotent
    await Promise.all([
      this.client.sAdd(`follows:${followerId}`, targetId),
      this.client.sAdd(`followers:${targetId}`, followerId),
      this.client.set(`follow:${followerId}:${targetId}`, '1'),
    ]);
    return true;
  }

  async unfollow(followerId, targetId) {
    if (!this.client) return false;
    await Promise.all([
      this.client.sRem(`follows:${followerId}`, targetId),
      this.client.sRem(`followers:${targetId}`, followerId),
      this.client.del(`follow:${followerId}:${targetId}`),
    ]);
    return true;
  }

  async isFollowing(followerId, targetId) {
    if (!this.client) return false;
    return !!(await this.client.get(`follow:${followerId}:${targetId}`));
  }

  async getFollowers(userId) {
    if (!this.client) return [];
    return this.client.sMembers(`followers:${userId}`);
  }

  async getFollowing(userId) {
    if (!this.client) return [];
    return this.client.sMembers(`follows:${userId}`);
  }

  async getFollowerCount(userId) {
    if (!this.client) return 0;
    return this.client.sCard(`followers:${userId}`);
  }

  async getFollowingCount(userId) {
    if (!this.client) return 0;
    return this.client.sCard(`follows:${userId}`);
  }
}

module.exports = FollowService;
