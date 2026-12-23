import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { CR_STALL_CATEGORY } from '../integrations/cr-stall-settings';
import { PrismaService } from '../prisma/prisma.service';
import { PatchOptionDto } from './dto/patch-option.dto';
import { UpsertOptionDto } from './dto/upsert-option.dto';

function optionError(error: unknown): never {
  if ((error as { code?: string })?.code === 'P2025') throw new NotFoundException('Option not found');
  throw error;
}

@Injectable()
export class AppConfigService {
  constructor(private prisma: PrismaService) {}

  async findAll() {
    const options = await this.prisma.appConfigOption.findMany({
      where: { category: { not: CR_STALL_CATEGORY } },
      orderBy: [{ category: 'asc' }, { order: 'asc' }, { label: 'asc' }],
    });
    // Group by category
    const grouped: Record<string, typeof options> = {};
    for (const o of options) {
      if (!grouped[o.category]) grouped[o.category] = [];
      grouped[o.category].push(o);
    }
    return grouped;
  }

  async findByCategory(category: string) {
    if (category === CR_STALL_CATEGORY) return [];
    return this.prisma.appConfigOption.findMany({
      where: { category },
      orderBy: [{ order: 'asc' }, { label: 'asc' }],
    });
  }

  async upsert(dto: UpsertOptionDto) {
    if (dto.category === CR_STALL_CATEGORY) throw new ForbiddenException('Reserved configuration category');
    return this.prisma.appConfigOption.upsert({
      where: { category_value: { category: dto.category, value: dto.value } },
      create: { category: dto.category, value: dto.value, label: dto.label, active: dto.active ?? true, order: dto.order ?? 0 },
      update: { label: dto.label, active: dto.active ?? true, order: dto.order ?? 0 },
    });
  }

  async patch(id: string, dto: PatchOptionDto) {
    const { label, active, order } = dto;
    return this.prisma.appConfigOption.update({
      where: { id, category: { not: CR_STALL_CATEGORY } }, data: { label, active, order },
    }).catch(optionError);
  }

  async remove(id: string) {
    return this.prisma.appConfigOption.delete({
      where: { id, category: { not: CR_STALL_CATEGORY } },
    }).catch(optionError);
  }
}
