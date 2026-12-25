/** @fileoverview 手机联动端的 React 入口文件，负责挂载根组件 `MobileApp`。 */

import React from 'react';
import ReactDOM from 'react-dom/client';
import { MobileApp } from './MobileApp';
import '../index.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <MobileApp />
  </React.StrictMode>
);
