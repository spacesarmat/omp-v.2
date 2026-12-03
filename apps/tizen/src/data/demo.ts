import type { CardOptions } from '@omp/ui-web';

/** Демонстрационные данные главного экрана Tizen-приложения. */
export interface DemoRow {
  title: string;
  items: CardOptions[];
}

export const demoRows: DemoRow[] = [
  {
    title: 'Рекомендуем сегодня',
    items: [
      { title: 'Полярная ночь', subtitle: 'Детектив · 8 серий', badge: 'NEW' },
      { title: 'Ветер перемен', subtitle: 'Драма · 2024' },
      { title: 'Код города', subtitle: 'Триллер · 2023' },
      { title: 'Морской узел', subtitle: 'Приключения · 2022' },
    ],
  },
  {
    title: 'Фильмы',
    items: [
      { title: 'Дорога на север' },
      { title: 'Тёплый дождь' },
      { title: 'Стеклянный дом' },
      { title: 'Последний сеанс' },
      { title: 'Тихий прибой' },
      { title: 'Ночной маршрут' },
    ],
  },
  {
    title: 'Сериалы',
    items: [
      { title: 'Пятый этаж', subtitle: '2 сезона' },
      { title: 'Линия связи', subtitle: '1 сезон' },
      { title: 'Белый шум', subtitle: '3 сезона' },
    ],
  },
];
