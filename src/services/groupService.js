'use strict';

// Group service (hub#1202).
// Redis keys:
//   group:<groupId>          HASH  — { id, name, ownerId, createdAt }
//   groups:owner:<ownerId>   SET   — groupIds for this owner
//   group:<groupId>:members  SET   — userIds in this group

const crypto = require('crypto');

class GroupService {
  constructor({ redisMesh }) {
    this.redisMesh = redisMesh;
  }

  get client() { return this.redisMesh && this.redisMesh.client; }

  async create({ name, ownerId, memberUserIds = [] }) {
    if (!name || !ownerId) throw new Error('name and ownerId required');
    const id = `grp_${crypto.randomBytes(8).toString('base64url')}`;
    const group = { id, name, ownerId, createdAt: new Date().toISOString() };
    await this.client.hSet(`group:${id}`, group);
    await this.client.sAdd(`groups:owner:${ownerId}`, id);
    if (memberUserIds.length) {
      await this.client.sAdd(`group:${id}:members`, memberUserIds);
    }
    return { ...group, memberCount: memberUserIds.length };
  }

  async get(groupId) {
    if (!this.client) return null;
    const fields = await this.client.hGetAll(`group:${groupId}`);
    if (!fields || !fields.id) return null;
    const memberCount = await this.client.sCard(`group:${groupId}:members`);
    return { ...fields, memberCount };
  }

  async listByOwner(ownerId) {
    if (!this.client) return [];
    const ids = await this.client.sMembers(`groups:owner:${ownerId}`);
    const groups = await Promise.all(ids.map(id => this.get(id)));
    return groups.filter(Boolean);
  }

  async addMembers(groupId, userIds) {
    if (!this.client || !userIds.length) return 0;
    const added = await this.client.sAdd(`group:${groupId}:members`, userIds);
    return added;
  }

  async removeMember(groupId, userId) {
    if (!this.client) return false;
    await this.client.sRem(`group:${groupId}:members`, userId);
    return true;
  }

  async getMembers(groupId) {
    if (!this.client) return [];
    return this.client.sMembers(`group:${groupId}:members`);
  }

  async delete(groupId, ownerId) {
    if (!this.client) return false;
    const group = await this.get(groupId);
    if (!group || group.ownerId !== ownerId) return false;
    await Promise.all([
      this.client.del(`group:${groupId}`),
      this.client.del(`group:${groupId}:members`),
      this.client.sRem(`groups:owner:${ownerId}`, groupId),
    ]);
    return true;
  }
}

module.exports = GroupService;
