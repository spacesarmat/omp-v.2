import type { CardOptions } from '@omp/ui-web';

/**
 * Демонстрационные данные главного экрана.
 *
 * Пока нет API — данные лежат отдельным файлом, чтобы замена на реальный
 * источник была точечной.
 */
export interface DemoRow {
  title: string;
  items: CardOptions[];
}

export const demoRows: DemoRow[] = [
  {
    title: 'Продолжить просмотр',
    items: [
      { title: 'Северный ветер', subtitle: '42 мин · серия 3', badge: '4K' },
      { title: 'Тихий океан', subtitle: '1 ч 48 мин', badge: 'HD' },
      { title: 'Городские огни', subtitle: '35 мин · серия 7' },
      { title: 'Ночная смена', subtitle: '52 мин · серия 1' },
    ],
  },
  {
    title: 'Популярное на этой неделе',
    items: [
      { title: 'Красная линия', badge: 'ТОП' },
      { title: 'Дом у моря' },
      { title: 'Пятый элемент' },
      { title: 'Седьмое небо' },
      { title: 'Пыль дорог' },
    ],
  },
  {
    title: 'Телеканалы',
    items: [
      { title: 'OMP Кино', subtitle: 'Прямой эфир', wide: true },
      { title: 'OMP Спорт', subtitle: 'Прямой эфир', wide: true },
      { title: 'OMP Дети', subtitle: 'Прямой эфир', wide: true },
    ],
  },
];
